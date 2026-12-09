"""Plan or archive the IEC's public 2026 municipal results via its WebForms page.

The HTTP client uses the standard library. Legacy Excel screening uses xlrd.
"""
import argparse
import csv
from dataclasses import dataclass
import hashlib
from html.parser import HTMLParser
from http.cookiejar import CookieJar
from io import BytesIO, StringIO
import json
from pathlib import Path
import re
import unicodedata
import time
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urljoin, urlsplit, urlunsplit
from urllib.request import HTTPCookieProcessor, HTTPRedirectHandler, Request, build_opener
from xml.etree import ElementTree as ET
from zipfile import BadZipFile, ZipFile


ORIGIN = "https://results.elections.org.za"
PAGE = ORIGIN + "/home/Downloads/ME-Results"
ROBOTS = ORIGIN + "/robots.txt"
AGENT = "OpenPulseIECArchive"
ELECTION = "ctl00$MainContent$ddlElections"
ELECTION_LABEL = "2026 LOCAL GOVERNMENT ELECTIONS"
REPORT = "ctl00$MainContent$radReports"
CONTROL_PREFIX = "ctl00$MainContent$"


@dataclass(frozen=True)
class Report:
    key: str
    title: str
    province: str
    municipality: str
    ward: str = ""
    party: str = ""
    ballot: str = ""

    @property
    def formats(self):
        return ("excel", "csv") if self.ballot else ("excel",)


REPORTS = (
    Report("party-results", "Party Results", "ddlPartyResultsProvinces",
           "ddlPartyResultsMunicipalities", party="ddlPartyResultsParties"),
    Report("seat-calculation-detail", "Seat Calculation Detail", "ddlSealCalculationProvinces",
           "ddlSeatCalculationMunicipalities"),
    Report("detailed-results", "Downloadable detailed results", "ddlProvinceDownloadableDetailedResults",
           "ddlMunicipalityDownloadableDetailedResults", ward="ddlWardsDownloadableDetailedResults",
           ballot="ddlBallotTypeDownloadableDetailedResults"),
    Report("results-summary", "Results Summary", "ddlResultsSummaryProvinces",
           "ddlResultsSummaryMunicipalities", ward="ddlResultsSummaryWards"),
    Report("voter-turnout", "Percentage Voter Turnout", "ddlProvinceVoterTurnout",
           "ddlMunicipalityVoterTurnout", ward="ddlWardsVoterTurnout"),
    Report("spoilt-votes", "Spoilt Votes", "ddlProvinceSpoiltVotes",
           "ddlMunicipalitySpoiltVotes", ward="ddlWardsSpoiltVotes"),
)
CHALLENGE = re.compile(
    rb"cf-chl-|challenge-platform|<title[^>]*>\s*(?:just a moment|attention required|"
    rb"access denied|request blocked|security verification|pardon our interruption)"
    rb"|(?:verify|confirm) (?:that )?you are human|g-recaptcha|hcaptcha\.com",
    re.I,
)
PERSONAL_ID = re.compile(
    r"(?<![\w*])[0-9](?:[ .-]?[0-9]){12}(?![\w*])"
    r"|(?<![\w*])(?:[0-9]{4,7}[Xx*]{3,9}[0-9]{0,5}|[Xx*]{3,9}[0-9]{4,7})(?![\w*])"
)
ID_HEADER = re.compile(r"\b(?:national id|identity (?:number|no)|id (?:number|no))\b", re.I)
MAX_BYTES = 128 * 1024 * 1024
AGGREGATE_LABELS = {"all provinces", "all municipalities", "all ballot types", "all wards", "all parties"}


class Stop(Exception):
    """Stop the run without retrying or disclosing request or response contents."""


class Unavailable(Exception):
    """An expected control or safe export was absent for a target."""


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def robots_rules(content):
    groups = []
    agents, directives = [], []
    for raw in content.splitlines():
        key, sep, value = raw.partition("#")[0].partition(":")
        if not sep:
            continue
        key, value = key.strip().lower(), value.strip()
        if key == "user-agent":
            if directives:
                groups.append((agents, directives))
                agents, directives = [], []
            agents.append(value.lower())
        elif agents and key in {"allow", "disallow", "crawl-delay", "request-rate"}:
            directives.append((key, value))
    groups.append((agents, directives))
    matched = [rules for names, rules in groups if AGENT.lower() in names]
    if not matched:
        matched = [rules for names, rules in groups if "*" in names]
    return [rule for rules in matched for rule in rules]


def robots_permits(rules, url):
    parts = urlsplit(url)
    path = parts.path or "/"
    if parts.query:
        path += "?" + parts.query
    matches = []
    for key, pattern in rules:
        if key not in {"allow", "disallow"} or not pattern:
            continue
        prefix = pattern.removesuffix("$")
        regex = re.escape(prefix).replace(r"\*", ".*") + (r"\Z" if pattern.endswith("$") else "")
        if re.match(regex, path):
            matches.append((len(prefix.replace("*", "")), key == "allow"))
    return not matches or max(matches)[1]


@dataclass
class Reply:
    url: str
    status: int
    headers: object
    body: bytes


class Client:
    def __init__(self, operator):
        self.opener = build_opener(NoRedirect(), HTTPCookieProcessor(CookieJar()))
        self.user_agent = f"{AGENT}/1.0 ({operator})"
        self.rules = []
        self.last_request = None
        self.interval = 2.0

    def load_robots(self):
        reply = self.request(ROBOTS, robots=True)
        if reply.status == 404:
            return
        if reply.headers.get_content_type() == "text/html" or b"<html" in reply.body.lower():
            raise Stop("robots.txt returned HTML")
        try:
            self.rules = robots_rules(reply.body.decode("utf-8-sig"))
            for key, value in self.rules:
                if key == "crawl-delay":
                    self.interval = max(self.interval, int(value))
                if key == "request-rate":
                    requests, seconds = map(int, value.split("/"))
                    self.interval = max(self.interval, seconds / requests)
        except (UnicodeError, ValueError, ZeroDivisionError):
            raise Stop("robots.txt could not be interpreted") from None

    def request(self, url, fields=None, *, robots=False, export=False):
        for _ in range(6):
            parts = urlsplit(url)
            if parts.scheme != "https" or parts.netloc != urlsplit(ORIGIN).netloc:
                raise Stop("IEC request left the reviewed results origin")
            # Some of the rendered download links contain literal spaces.
            path = quote(parts.path, safe="/%:@!$&'()*+,;=-._~")
            query = quote(parts.query, safe="/%?:@!$&'()*+,;=-._~")
            url = urlunsplit((parts.scheme, parts.netloc, path, query, ""))
            if not robots and not robots_permits(self.rules, url):
                raise Stop("robots.txt disallowed the requested path")
            if self.last_request is not None:
                time.sleep(max(0, self.interval - (time.monotonic() - self.last_request)))
            request = Request(url, data=None if fields is None else urlencode(fields).encode("ascii"),
                              headers={"User-Agent": self.user_agent, "Accept-Encoding": "identity"})
            self.last_request = time.monotonic()
            try:
                response = self.opener.open(request, timeout=45)
            except HTTPError as error:
                response = error
            except (URLError, TimeoutError, OSError):
                raise Stop("IEC transport failed") from None
            with response:
                code, headers = response.code, response.headers
                if headers.get("cf-mitigated", "").lower() == "challenge":
                    raise Stop(f"IEC challenge at HTTP {code}")
                try:
                    body = response.read(MAX_BYTES + 1)
                except (TimeoutError, OSError):
                    raise Stop("IEC response read failed") from None
            if CHALLENGE.search(body[:262144]):
                raise Stop(f"IEC challenge at HTTP {code}")
            if code in {301, 302, 303, 307, 308} and headers.get("Location"):
                if fields is not None and code in {307, 308}:
                    raise Stop("IEC requested replay of a form submission")
                url = urljoin(url, headers["Location"])
                fields = None
                continue
            if len(body) > MAX_BYTES:
                raise Stop("IEC response exceeded the archive size limit")
            if code == 200 or (robots and code == 404):
                return Reply(url, code, headers, body)
            if export and code in {404, 410}:
                raise Unavailable(f"the IEC export link returned HTTP {code}")
            raise Stop(f"IEC returned HTTP {code}")
        raise Stop("IEC redirect limit reached")


def label(text):
    return " ".join(text.split()).casefold()


class Form(HTMLParser):
    """Collect rendered controls and preserve successful WebForms input values."""

    def __init__(self, reply):
        super().__init__(convert_charrefs=True)
        self.url = reply.url
        self.action = None
        self.fields, self.selects, self.radios, self.labels = {}, {}, {}, {}
        self.exports = {}
        self.capture = None
        self.select = None
        self.in_form = False
        self.feed(reply.body.decode("utf-8-sig", errors="replace"))

    def handle_starttag(self, tag, attributes):
        a = dict(attributes)
        if tag == "form" and self.action is None and a.get("method", "").lower() == "post":
            self.action, self.in_form = urljoin(self.url, a.get("action", "")), True
        if not self.in_form or "disabled" in a:
            return
        name, value = a.get("name"), a.get("value", "")
        if tag == "input" and name:
            kind = a.get("type", "text")
            if kind in {"hidden", "text"} or (kind in {"checkbox", "radio"} and "checked" in a):
                self.fields[name] = value
            if kind == "radio":
                event = re.search(r"__doPostBack\('([^']+)',''\)", a.get("onclick", "").replace("\\'", "'"))
                self.radios.setdefault(name, []).append((a.get("id"), value, event[1] if event else None))
        if tag == "select" and name:
            self.select = name
            self.selects[name] = []
        if tag in {"option", "label"}:
            self.capture = (tag, a, [])
        if tag == "a" and a.get("href"):
            match = re.fullmatch(r"MainContent_imgbtn(EXCEL|CSV)[A-Za-z]+", a.get("id", ""))
            if match:
                self.exports.setdefault(match[1].lower(), []).append(urljoin(self.url, a["href"]))

    def handle_data(self, text):
        if self.capture:
            self.capture[2].append(text)

    def handle_endtag(self, tag):
        if tag == "form":
            self.in_form = False
        if tag == "select":
            self.select = None
        if not self.capture or self.capture[0] != tag:
            return
        _, a, parts = self.capture
        self.capture = None
        text = " ".join("".join(parts).split())
        if tag == "option" and self.select and "value" in a:
            self.selects[self.select].append((a["value"], text))
            if "selected" in a or self.select not in self.fields:
                self.fields[self.select] = a["value"]
        if tag == "label" and a.get("for"):
            self.labels[a["for"]] = text

    def post(self, client, event="", changes=None, argument=""):
        if not self.action or "__VIEWSTATE" not in self.fields:
            raise Unavailable("expected WebForms state was absent")
        data = {**self.fields, **(changes or {}), "__EVENTTARGET": event, "__EVENTARGUMENT": argument}
        return client.request(self.action, data)

    def election_value(self):
        return only([value for value, text in self.selects.get(ELECTION, []) if label(text) == label(ELECTION_LABEL)],
                    "2026 election selector was absent or ambiguous")

    def report_selection(self, report):
        return only([(value, event) for key, value, event in self.radios.get(REPORT, [])
                     if event and label(self.labels.get(key, "")).startswith(label(report))],
                    "report selector was absent or ambiguous")

    def choices(self, control, *, aggregate=False):
        options = []
        for value, text in self.selects.get(CONTROL_PREFIX + control, []):
            name = label(text)
            if not value or not name or name.startswith(("choose ", "select ")):
                continue
            if (name in AGGREGATE_LABELS) == aggregate:
                check_text(text)
                options.append((value, text))
        return options

    def choose(self, client, control, option):
        name = CONTROL_PREFIX + control
        result = Form(self.post(client, name, {name: option[0]}))
        if result.fields.get(name) != option[0]:
            raise Unavailable("IEC form did not confirm its selected option")
        return result



def only(values, reason):
    if len(values) != 1:
        raise Unavailable(reason)
    return values[0]


def check_text(text):
    if PERSONAL_ID.search(text) or ID_HEADER.search(text):
        raise Stop("a response triggered the personal identifier check")


def read_legacy_excel(payload):
    try:
        import xlrd
    except ImportError:
        raise Unavailable("legacy Excel screening requires xlrd") from None
    try:
        workbook = xlrd.open_workbook(file_contents=payload, on_demand=True, logfile=StringIO())
        try:
            populated = False
            for sheet in workbook.sheets():
                populated |= sheet.nrows > 1 and sheet.ncols > 1
                for row in sheet.get_rows():
                    for cell in row:
                        value = cell.value
                        if cell.ctype == xlrd.XL_CELL_NUMBER and value.is_integer():
                            value = int(value)
                        check_text(str(value))
            if not populated:
                raise Unavailable("the legacy Excel export lacked tabular results")
        finally:
            workbook.release_resources()
    except (xlrd.biffh.XLRDError, OSError, ValueError):
        raise Unavailable("the legacy Excel export could not be screened") from None


def archive_extension(reply, fmt):
    content_type = reply.headers.get_content_type()
    filename = reply.headers.get_filename()
    suffix = Path(filename or urlsplit(reply.url).path).suffix.casefold()
    if fmt == "excel" and suffix == ".xls" and reply.body.startswith(bytes.fromhex("D0CF11E0A1B11AE1")):
        read_legacy_excel(reply.body)
        return ".xls"
    if fmt == "excel" and reply.body.startswith(b"PK\x03\x04") and (suffix == ".xlsx" or content_type ==
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"):
        try:
            with ZipFile(BytesIO(reply.body)) as workbook:
                if sum(info.file_size for info in workbook.infolist()) > 4 * MAX_BYTES:
                    raise Unavailable("the workbook expanded beyond the archive size limit")
                if "xl/workbook.xml" not in workbook.namelist():
                    raise Unavailable("the Excel export was missing a workbook")
                for name in workbook.namelist():
                    if name.endswith(".xml"):
                        root = ET.fromstring(workbook.read(name))
                        for node in root.iter():
                            check_text(node.text or "")
                            if node.tag.endswith("}si"):
                                check_text("".join(n.text or "" for n in node.findall(".//{*}t")))
            return ".xlsx"
        except (BadZipFile, ET.ParseError):
            raise Unavailable("the Excel export could not be read") from None
    if fmt == "csv" and (suffix == ".csv" or content_type in {"text/csv", "application/csv"}):
        try:
            encoding = "utf-16" if reply.body.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig"
            text = reply.body.decode(encoding)
            if text.lstrip().startswith("<"):
                raise Unavailable("the CSV export returned markup")
            rows = csv.reader(StringIO(text, newline=""), strict=True)
            first = next(rows, [])
            if len(first) < 2 or not next(rows, []):
                raise Unavailable("the CSV export lacked tabular results")
            check_text(text)
            return ".csv"
        except (UnicodeError, csv.Error):
            raise Unavailable("the CSV export could not be read") from None
    raise Unavailable("the response format could not be verified for archival")


def plan():
    return [
        {"report": report.key, "label": report.title,
         "levels": ["P", "M"] + (["W"] if report.ward else []), "formats": list(report.formats)}
        for report in REPORTS
    ]


def slug(value):
    normalized = unicodedata.normalize("NFKD", value).encode("ascii", "ignore").decode("ascii").lower()
    result = re.sub(r"[^a-z0-9]+", "-", normalized).strip("-")
    if not result:
        raise Unavailable("the displayed scope could not be represented in a filename")
    return result


class Archive:
    def __init__(self, output, resume):
        output.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.output = output
        self.manifest = output / "SHA256SUMS"
        self.halt_marker = output / ".halted"
        self.saved = {}
        self.skipped = 0
        if self.halt_marker.exists():
            raise Stop("the archive is halted after an access restriction")
        if not self.manifest.exists():
            self.manifest.touch(mode=0o600, exist_ok=False)
        existing = {path.relative_to(output) for path in output.rglob("*") if path.is_file()}
        existing.discard(self.manifest.relative_to(output))
        if (existing or self.manifest.stat().st_size) and not resume:
            raise Stop("the raw archive already contains results. Use --resume for an interrupted run")
        for line in self.manifest.read_text(encoding="ascii").splitlines():
            match = re.fullmatch(r"([a-f0-9]{64})  ([a-z0-9/.-]+)", line)
            if not match:
                raise Stop("the existing archive manifest is invalid")
            digest, name = match.groups()
            path = Path(name)
            if path not in existing:
                raise Stop("an existing archive entry is missing or duplicated")
            file = output / path
            if file.is_symlink() or output.resolve() not in file.resolve().parents:
                raise Stop("an existing archive entry points outside the raw directory")
            check = hashlib.sha256()
            with file.open("rb") as stream:
                for block in iter(lambda: stream.read(1024 * 1024), b""):
                    check.update(block)
            if check.hexdigest() != digest:
                raise Stop("an existing archive entry failed its checksum")
            self.saved[path] = digest
            existing.remove(path)
        if existing:
            raise Stop("a file is missing from the existing archive manifest")

    def outcome(self, scope, **result):
        print(json.dumps({**scope, **result}), flush=True)

    def skip(self, scope, reason):
        self.skipped += 1
        self.outcome(scope, skipped=reason)

    def stem(self, report, scope):
        path = Path(report.key, scope["level"].lower())
        for key in ("province", "municipality", "ward", "party"):
            if key in scope:
                path = path / slug(scope[key])
        return path

    def saved_file(self, stem, fmt):
        suffixes = (".xls", ".xlsx") if fmt == "excel" else (".csv",)
        return next((stem.with_suffix(suffix) for suffix in suffixes
                     if stem.with_suffix(suffix) in self.saved), None)

    def report_saved(self, scope, fmt, path):
        self.outcome({**scope, "format": fmt}, file=path.as_posix(), sha256=self.saved[path], reused=True)

    def export(self, client, form, report, scope, *, broader=None):
        for fmt in report.formats:
            target = {**scope, "format": fmt}
            try:
                stem = self.stem(report, scope)
                prior = self.saved_file(stem, fmt)
                if prior:
                    self.report_saved(scope, fmt, prior)
                    continue
                href = only(form.exports.get(fmt, []), "IEC offered no unique export for this scope and format")
                if broader and href in broader.exports.get(fmt, []):
                    raise Unavailable("IEC displayed the broader export for this scope")
                response = client.request(href, export=True)
                suffix = archive_extension(response, fmt)
                path = stem.with_suffix(suffix)
                target_file = self.output / path
                target_file.parent.mkdir(parents=True, exist_ok=True)
                digest = hashlib.sha256(response.body).hexdigest()
                with target_file.open("xb") as file:
                    file.write(response.body)
                with self.manifest.open("a", encoding="ascii") as manifest:
                    manifest.write(f"{digest}  {path.as_posix()}\n")
                self.saved[path] = digest
                self.outcome(target, file=path.as_posix(), sha256=digest, bytes=len(response.body))
            except Unavailable as error:
                self.skip(target, str(error))


def aggregate(client, form, control):
    options = form.choices(control, aggregate=True)
    return form.choose(client, control, only(options, "aggregate selection was ambiguous")) if options else form


def archive_geography(client, archive, report, form, scope):
    if report.party:
        try:
            parties = form.choices(report.party, aggregate=True) or form.choices(report.party)
            if not parties:
                raise Unavailable("IEC offered no party choices at this scope")
            for option in parties:
                target = {**scope, "party": option[1]}
                try:
                    prior = archive.saved_file(archive.stem(report, target), "excel")
                    if prior:
                        archive.report_saved(target, "excel", prior)
                    else:
                        archive.export(client, form.choose(client, report.party, option), report, target)
                except Unavailable as error:
                    archive.skip(target, str(error))
        except Unavailable as error:
            archive.skip(scope, str(error))
    else:
        archive.export(client, form, report, scope)


def archive_wards(client, archive, report, municipality, broader, scope):
    if not report.ward:
        return
    scope = {**scope, "level": "W"}
    try:
        form = municipality
        if report.ballot:
            ballot = only([item for item in form.choices(report.ballot) if label(item[1]) == "ward"],
                          "IEC offered no unique Ward ballot at this municipality")
            form = form.choose(client, report.ballot, ballot)
        wards = form.choices(report.ward, aggregate=True) or form.choices(report.ward)
        if not wards:
            raise Unavailable("IEC offered no ward selections at this municipality")
        for ward in wards:
            target = {**scope, "ward": ward[1]}
            try:
                state = form.choose(client, report.ward, ward)
                archive.export(client, state, report, target, broader=broader)
            except Unavailable as error:
                archive.skip(target, str(error))
    except Unavailable as error:
        archive.skip(scope, str(error))


def archive_report(client, archive, election, report):
    base_scope = {"report": report.key}
    try:
        value, event = election.report_selection(report.title)
        start = Form(election.post(client, event, {REPORT: value}))
        provinces = start.choices(report.province)
        if not provinces:
            raise Unavailable("IEC offered no province choices for this report")
    except Unavailable as error:
        archive.skip(base_scope, str(error))
        return
    for option in provinces:
        province_scope = {**base_scope, "province": option[1]}
        try:
            province = start.choose(client, report.province, option)
        except Unavailable as error:
            archive.skip(province_scope, str(error))
            continue
        try:
            provincial = aggregate(client, province, report.municipality)
            archive_geography(client, archive, report, provincial, {**province_scope, "level": "P"})
        except Unavailable as error:
            archive.skip({**province_scope, "level": "P"}, str(error))
        municipalities = province.choices(report.municipality)
        if not municipalities:
            archive.skip({**province_scope, "level": "M"}, "IEC offered no municipality choices")
        for option in municipalities:
            mun_scope = {**province_scope, "municipality": option[1]}
            try:
                municipality = province.choose(client, report.municipality, option)
                municipal = aggregate(client, municipality, report.ballot) if report.ballot else municipality
                archive_geography(client, archive, report, municipal, {**mun_scope, "level": "M"})
                archive_wards(client, archive, report, municipality, municipal, mun_scope)
            except Unavailable as error:
                archive.skip(mun_scope, str(error))


def fetch(output, operator, resume):
    archive = Archive(output, resume)
    client = Client(operator)
    current = ""
    try:
        client.load_robots()
        landing = Form(client.request(PAGE))
        election = landing.election_value()
        election_form = Form(landing.post(client, ELECTION, {ELECTION: election}))
        if election_form.fields.get(ELECTION) != election:
            raise Stop("IEC form did not confirm the 2026 election")
        for report in REPORTS:
            current = report.key
            archive.outcome({"report": current}, status="started")
            archive_report(client, archive, election_form, report)
    except (Stop, Unavailable) as error:
        reason = str(error)
        if "challenge" in reason or reason in {"IEC returned HTTP 403", "IEC returned HTTP 429"}:
            archive.halt_marker.write_text(reason + "\n", encoding="ascii")
        archive.outcome({"report": current}, status="stopped", reason=reason,
                        files=len(archive.saved), skipped=archive.skipped)
        return 1
    except KeyboardInterrupt:
        archive.outcome({"report": current}, status="interrupted", files=len(archive.saved), skipped=archive.skipped)
        return 130
    archive.outcome({}, status="finished", files=len(archive.saved), skipped=archive.skipped)
    return 0 if archive.saved else 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    stages = parser.add_subparsers(dest="stage", required=True)
    stages.add_parser("plan", help="print the reviewed request plan without contacting the site")
    download = stages.add_parser("fetch", help="archive permitted public report exports")
    download.add_argument("--output", type=Path, required=True)
    download.add_argument("--resume", action="store_true", help="verify and reuse files after an interruption")
    download.add_argument("--operator", required=True, help="name for the User-Agent")
    args = parser.parse_args()
    if args.stage == "plan":
        print(json.dumps({"entry_page": PAGE, "minimum_request_interval_seconds": 2, "targets": plan(),
                          "geography": "Post each province and municipality offered by the form. "
                                       "Use its aggregate ward export where offered.",
                          "party": "Use all parties when offered. Otherwise select each advertised party.",
                          "unavailable_levels": {"party-results": ["W"], "seat-calculation-detail": ["W"]}}, indent=2))
        return 0
    if not re.fullmatch(r"[A-Za-z][A-Za-z .-]{0,79}", args.operator):
        parser.exit(2, "The operator name must contain only letters, spaces, periods or hyphens.\n")
    try:
        return fetch(args.output, args.operator, args.resume)
    except Stop as error:
        print(json.dumps({"status": "stopped", "reason": str(error)}))
        return 1
    except OSError:
        parser.exit(1, "The IEC archive could not be initialized or written.\n")


if __name__ == "__main__":
    raise SystemExit(main())
