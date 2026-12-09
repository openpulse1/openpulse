"""Plan or archive the IEC's public 2026 municipal results via its WebForms page.

The HTTP client uses the standard library. Screening uses xlrd for legacy Excel
and pdftotext for PDF fallback reports.
"""
import argparse
import csv
from dataclasses import dataclass
from datetime import date
from email.message import Message
import hashlib
from html.parser import HTMLParser
from http.cookiejar import CookieJar
from io import BytesIO, StringIO, TextIOWrapper
import json
from pathlib import Path, PurePosixPath
import re
import subprocess
import unicodedata
import time
from urllib.error import HTTPError, URLError
from urllib.parse import quote, unquote, urlencode, urljoin, urlsplit, urlunsplit
from urllib.request import HTTPCookieProcessor, HTTPRedirectHandler, Request, build_opener
from xml.etree import ElementTree as ET
from zipfile import BadZipFile, ZipFile


ORIGIN = "https://results.elections.org.za"
PUBLISHER_ORIGIN = "https://www.elections.org.za"
MUNICIPAL_PAGE = ORIGIN + "/home/Downloads/ME-Results"
NATIONAL_PAGE = ORIGIN + "/home/downloads/npe-results"
ELECTION_PAGES = {
    "municipal-2026": MUNICIPAL_PAGE,
    "national-2024": NATIONAL_PAGE,
    "national-2019": NATIONAL_PAGE,
    "national-2014": NATIONAL_PAGE,
    "national-2009": NATIONAL_PAGE,
    "municipal-2021": MUNICIPAL_PAGE,
    "municipal-2016": MUNICIPAL_PAGE,
    "municipal-2011": MUNICIPAL_PAGE,
}
AGENT = "OpenPulseIECArchive"
ELECTION = "ctl00$MainContent$ddlElections"
REPORT = "ctl00$MainContent$radReports"
CONTROL_PREFIX = "ctl00$MainContent$"
NATIONAL_BALLOT = CONTROL_PREFIX + "rdElectionType"


@dataclass(frozen=True)
class Report:
    key: str
    title: str
    province: str
    municipality: str
    ward: str = ""
    ballot: str = ""

    @property
    def formats(self):
        return ("excel", "csv") if self.key == "detailed-results" else ("excel", "pdf")


REPORTS = (
    Report("detailed-results", "Downloadable detailed results", "ddlProvinceDownloadableDetailedResults",
           "ddlMunicipalityDownloadableDetailedResults", ward="ddlWardsDownloadableDetailedResults",
           ballot="ddlBallotTypeDownloadableDetailedResults"),
    Report("seat-calculation-detail", "Seat Calculation Detail", "ddlSealCalculationProvinces",
           "ddlSeatCalculationMunicipalities"),
    Report("results-summary", "Results Summary", "ddlResultsSummaryProvinces",
           "ddlResultsSummaryMunicipalities", ward="ddlResultsSummaryWards"),
    Report("voter-turnout", "Percentage Voter Turnout", "ddlProvinceVoterTurnout",
           "ddlMunicipalityVoterTurnout", ward="ddlWardsVoterTurnout"),
    Report("spoilt-votes", "Spoilt Votes", "ddlProvinceSpoiltVotes",
           "ddlMunicipalitySpoiltVotes", ward="ddlWardsSpoiltVotes"),
)
NATIONAL_REPORTS = (
    Report("detailed-results", "Downloadable report data", "", ""),
    Report("seat-calculation-detail", "Seat Calculation", "", ""),
    Report("results-summary", "Results Summary", "ddlProvinceResultsSummary", "ddlMunicipalityResultsSummary"),
    Report("voter-turnout", "Voter Turnout", "ddlProvinceVoterTurnout", "ddlMunicipalityVoterTurnout"),
    Report("spoilt-votes", "Spoilt Votes", "ddlProvinceSpoiltVotes", "ddlMunicipalitySpoiltVotes"),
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
MAX_FORM_BYTES = 4 * 1024 * 1024
MAX_EXPORT_BYTES = 512 * 1024 * 1024
AGGREGATE_LABELS = {"all", "all provinces", "all municipalities", "all ballot types", "all wards"}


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
        self.rules = {}
        self.last_request = None
        self.interval = 2.0

    def load_robots(self, origin=ORIGIN):
        if origin in self.rules:
            return
        reply = self.request(origin + "/robots.txt", robots=True)
        if reply.status == 404:
            self.rules[origin] = []
            return
        if reply.headers.get_content_type() == "text/html" or b"<html" in reply.body.lower():
            raise Stop("robots.txt returned HTML")
        try:
            rules = robots_rules(reply.body.decode("utf-8-sig"))
            for key, value in rules:
                if key == "crawl-delay":
                    self.interval = max(self.interval, int(value))
                if key == "request-rate":
                    requests, seconds = map(int, value.split("/"))
                    self.interval = max(self.interval, seconds / requests)
            self.rules[origin] = rules
        except (UnicodeError, ValueError, ZeroDivisionError):
            raise Stop("robots.txt could not be interpreted") from None

    def request(self, url, fields=None, *, robots=False, export=False):
        for _ in range(6):
            parts = urlsplit(url)
            origin = f"{parts.scheme}://{parts.netloc}"
            if origin != ORIGIN and (origin != PUBLISHER_ORIGIN or not (export or robots)):
                if export:
                    raise Unavailable("the export link left the reviewed IEC origins")
                raise Stop("the IEC form request left the reviewed results origin")
            # Some of the rendered download links contain literal spaces.
            path = quote(parts.path, safe="/%:@!$&'()*+,;=-._~")
            query = quote(parts.query, safe="/%?:@!$&'()*+,;=-._~")
            url = urlunsplit((parts.scheme, parts.netloc, path, query, ""))
            if not robots:
                self.load_robots(origin)
                if not robots_permits(self.rules[origin], url):
                    if export:
                        raise Unavailable("robots.txt disallowed the export path")
                    raise Stop("robots.txt disallowed the requested form path")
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
                limit = MAX_EXPORT_BYTES if export else MAX_FORM_BYTES
                try:
                    body = response.read(limit + 1)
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
            if len(body) > limit:
                raise Stop("IEC response exceeded the archive size limit")
            if code == 200 or (robots and code == 404):
                return Reply(url, code, headers, body)
            if export and code in {404, 410}:
                raise Unavailable(f"the IEC export link returned HTTP {code}")
            raise Stop(f"IEC returned HTTP {code}")
        raise Stop("IEC redirect limit reached")


def is_bulk_link(url):
    return unquote(urlsplit(url).path).casefold().rstrip("/").endswith((".zip", "(zipped-csv)"))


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
            match = re.fullmatch(r"MainContent_imgbtn(EXCEL|CSV|PDF)[A-Za-z]+", a.get("id", ""))
            if match:
                self.exports.setdefault(match[1].lower(), []).append(urljoin(self.url, a["href"]))
            if is_bulk_link(a["href"]):
                href = urljoin(self.url, a["href"])
                bulk = self.exports.setdefault("bulk", [])
                if href not in bulk:
                    bulk.append(href)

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

    def election_options(self, year):
        matches = [
            (name, value, text)
            for name, options in self.selects.items()
            if name == ELECTION or name.lower().endswith(("$ddlelection", "$ddlelections"))
            for value, text in options
            if re.search(rf"\b{year}\b", label(text)) and not re.search(r"\bby[ -]election", label(text))
        ]
        if not matches:
            raise Unavailable(f"IEC did not offer the {year} election")
        if len({name for name, _, _ in matches}) != 1:
            raise Unavailable(f"IEC exposed ambiguous election selectors for {year}")
        return matches

    def report_selection(self, report):
        wanted = label(report)
        labels = (wanted, wanted.removeprefix("percentage "))
        return only([
            (name, value, event)
            for name, options in self.radios.items()
            if name == REPORT or "report" in name.lower()
            for key, value, event in options
            if event and label(self.labels.get(key, "")).startswith(labels)
        ], "report selector was absent or ambiguous")

    def ballot_choices(self):
        return [(chosen, event, self.labels.get(key, ""))
                for key, chosen, event in self.radios.get(NATIONAL_BALLOT, [])
                if self.labels.get(key)]

    def control(self, preferred, role):
        if CONTROL_PREFIX + preferred in self.selects:
            return preferred
        aliases = {"province": ("provin",), "municipality": ("municipal",),
                   "ward": ("ward",), "ballot": ("ballot",)}
        candidates = [
            name.removeprefix(CONTROL_PREFIX)
            for name in self.selects
            if name.startswith(CONTROL_PREFIX) and any(
                word in name.lower() for word in aliases[role])
        ]
        return only(candidates, f"IEC offered no unique {role} control") if candidates else preferred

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


def check_csv_line(line, delimiter):
    if ID_HEADER.search(line) or not delimiter:
        check_text(line)
        return
    if not PERSONAL_ID.search(line):
        return
    for field in next(csv.reader([line], delimiter=delimiter)):
        field = field.strip()
        if not re.fullmatch(r"[-+]?[0-9]+\.[0-9]+", field):
            check_text(field)
            continue
        digits = field.lstrip("+-").replace(".", "")
        if len(digits) != 13:
            check_text(field)
            continue
        # A fractional coordinate or measure cannot be an ID if its leading
        # digits could not encode a date of birth in either supported century.
        year, month, day = (int(digits[i:i + 2]) for i in (0, 2, 4))
        for century in (1900, 2000):
            try:
                date(century + year, month, day)
            except ValueError:
                continue
            check_text(field)
            break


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
                        if cell.ctype == xlrd.XL_CELL_TEXT:
                            check_text(cell.value)
                        elif cell.ctype == xlrd.XL_CELL_NUMBER and cell.value.is_integer():
                            check_text(str(int(cell.value)))
            if not populated:
                raise Unavailable("the legacy Excel export lacked tabular results")
        finally:
            workbook.release_resources()
    except (xlrd.biffh.XLRDError, OSError, ValueError):
        raise Unavailable("the legacy Excel export could not be screened") from None


class PublishedZipLinks(HTMLParser):
    def __init__(self, reply, *, allow_catalog=False):
        super().__init__()
        self.matches = {}
        self.url = reply.url
        self.allow_catalog = allow_catalog
        self.anchor = None
        self.feed(reply.body.decode("utf-8", errors="replace"))

    def handle_starttag(self, tag, attrs):
        href = dict(attrs).get("href")
        if tag == "a" and href:
            url = urljoin(self.url, href)
            if urlsplit(url).path.casefold().endswith(".zip") or (self.allow_catalog and is_bulk_link(url)):
                self.anchor = (url, [])

    def handle_data(self, data):
        if self.anchor is not None:
            self.anchor[1].append(data)

    def handle_endtag(self, tag):
        if tag != "a" or self.anchor is None:
            return
        url, text = self.anchor
        self.anchor = None
        link_text = label(" ".join(text))
        sized_download = bool(re.fullmatch(r"download\s*\([0-9.]+\s*(?:kb|mb|gb)\)", link_text))
        self.matches[url] = self.matches.get(url, False) or sized_download

    def candidates(self):
        sized = [url for url, marked in self.matches.items() if marked]
        return sized or list(self.matches)


def screen_bulk_archive(reply):
    try:
        with ZipFile(BytesIO(reply.body)) as archive:
            members = [info for info in archive.infolist() if not info.is_dir()]
            if not members or sum(info.file_size for info in members) > MAX_EXPORT_BYTES:
                raise Unavailable("the bulk archive was empty or exceeded the file size limit")
            for item in members:
                path = PurePosixPath(item.filename)
                if path.is_absolute() or ".." in path.parts or chr(92) in item.filename:
                    raise Unavailable("the bulk archive had an unsafe member path")
                check_text(item.filename)
                suffix = path.suffix.casefold()
                if suffix not in {".csv", ".xls", ".xlsx"}:
                    raise Unavailable("the bulk archive included an unsupported member format")
                member = Reply(ORIGIN + "/" + quote(path.name), 200, Message(), archive.read(item))
                archive_extension(member, "csv" if suffix == ".csv" else "excel")
    except (BadZipFile, RuntimeError, OSError):
        raise Unavailable("the bulk archive could not be screened") from None


def archive_extension(reply, fmt):
    content_type = reply.headers.get_content_type()
    filename = reply.headers.get_filename()
    suffix = Path(filename or urlsplit(reply.url).path).suffix.casefold()
    if fmt == "bulk" and reply.body.startswith(b"PK\x03\x04"):
        screen_bulk_archive(reply)
        return ".zip"
    if fmt == "pdf" and reply.body.startswith(b"%PDF-"):
        try:
            result = subprocess.run(
                ["pdftotext", "-enc", "UTF-8", "-", "-"], input=reply.body, capture_output=True,
                check=True, timeout=30,
            )
            text = result.stdout.decode("utf-8")
        except (OSError, subprocess.SubprocessError, UnicodeError):
            raise Unavailable("the PDF report could not be screened") from None
        if not text.strip():
            raise Unavailable("the PDF report lacked extractable text")
        check_text(text)
        return ".pdf"
    if fmt == "excel" and suffix == ".xls" and reply.body.startswith(bytes.fromhex("D0CF11E0A1B11AE1")):
        read_legacy_excel(reply.body)
        return ".xls"
    if fmt == "excel" and reply.body.startswith(b"PK\x03\x04") and (suffix == ".xlsx" or content_type ==
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"):
        try:
            with ZipFile(BytesIO(reply.body)) as workbook:
                if sum(info.file_size for info in workbook.infolist()) > 4 * MAX_EXPORT_BYTES:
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
        sample = reply.body[:512]
        if sample.startswith((b"\xff\xfe", b"\xfe\xff")):
            encodings = ("utf-16",)
        elif sample[1::2].count(0) > len(sample) // 4 and sample[::2].count(0) == 0:
            encodings = ("utf-16-le",)
        elif sample[::2].count(0) > len(sample) // 4 and sample[1::2].count(0) == 0:
            encodings = ("utf-16-be",)
        else:
            # Preserve the supplied bytes. A single-byte decoder keeps the CSV structure
            # and identifier screening usable in exports with legacy mixed encodings.
            encodings = ("utf-8-sig", "cp1252", "latin-1")
        for encoding in encodings:
            try:
                with TextIOWrapper(BytesIO(reply.body), encoding=encoding, newline="") as stream:
                    wide_lines = 0
                    delimiter = None
                    for line in stream:
                        if chr(0) in line:
                            raise Unavailable("the CSV export contained unexpected null characters")
                        if not wide_lines and line.lstrip().startswith("<"):
                            raise Unavailable("the CSV export returned markup")
                        if delimiter is None:
                            delimiter = next((sep for sep in (",", ";", "\t") if sep in line), None)
                        check_csv_line(line, delimiter)
                        if wide_lines >= 2:
                            continue
                        if delimiter and len(next(csv.reader([line], delimiter=delimiter))) >= 2:
                            wide_lines += 1
                if wide_lines >= 2:
                    return ".csv"
                raise Unavailable("the CSV export lacked tabular results")
            except UnicodeDecodeError:
                continue
            except csv.Error:
                raise Unavailable("the CSV export could not be read") from None
        raise Unavailable("the CSV export did not use a supported text encoding")
    raise Unavailable("the response format could not be verified for archival")


def plan(election_key):
    if election_key.startswith("national-"):
        return [
            {"report": report.key, "label": report.title,
             "levels": (["bulk"] if report.key == "detailed-results" else ["N"] if not report.province
                        else ["N", "P", "M"]),
             "formats": (["official CSV/Excel ZIP"] if report.key == "detailed-results" else list(report.formats))}
            for report in NATIONAL_REPORTS
        ]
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
        for key in ("variant", "province", "municipality", "ward"):
            if key in scope:
                path = path / slug(scope[key])
        return path

    def saved_file(self, stem, fmt):
        suffixes = (".xls", ".xlsx") if fmt == "excel" else (".zip",) if fmt == "bulk" else (f".{fmt}",)
        return next((stem.with_suffix(suffix) for suffix in suffixes
                     if stem.with_suffix(suffix) in self.saved), None)

    def report_saved(self, scope, fmt, path):
        self.outcome({**scope, "format": fmt}, file=path.as_posix(), sha256=self.saved[path], reused=True)

    def export(self, client, form, report, scope, *, broader=None, formats=None):
        candidates = formats or report.formats
        if report.key != "detailed-results":
            for fmt in candidates:
                prior = self.saved_file(self.stem(report, scope), fmt)
                if prior:
                    self.report_saved(scope, fmt, prior)
                    return
        last_error = None
        for fmt in candidates:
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
                if (fmt == "bulk" and response.headers.get_content_type() == "text/html"
                        and unquote(urlsplit(href).path).casefold().rstrip("/").endswith("(zipped-csv)")):
                    published = only(PublishedZipLinks(response).candidates(),
                                     "the IEC download page offered no unique ZIP link")
                    response = client.request(published, export=True)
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
                if report.key != "detailed-results":
                    return
            except Unavailable as error:
                if report.key == "detailed-results":
                    self.skip(target, str(error))
                else:
                    last_error = error
        if last_error:
            self.skip(scope, str(last_error))


def aggregate(client, form, control):
    options = form.choices(control, aggregate=True)
    return form.choose(client, control, only(options, "aggregate selection was ambiguous")) if options else form


def archive_wards(client, archive, report, municipality, broader, scope):
    if not report.ward:
        return
    scope = {**scope, "level": "W"}
    try:
        form = municipality
        if report.ballot:
            ballot_control = form.control(report.ballot, "ballot")
            ballot_options = form.choices(ballot_control)
            if ballot_options:
                ballot = only([item for item in ballot_options if label(item[1]) == "ward"],
                              "IEC offered no unique Ward ballot at this municipality")
                form = form.choose(client, ballot_control, ballot)
        ward_control = form.control(report.ward, "ward")
        wards = form.choices(ward_control, aggregate=True) or form.choices(ward_control)
        if not wards:
            raise Unavailable("IEC offered no ward selections at this municipality")
        for ward in wards:
            target = {**scope, "ward": ward[1]}
            try:
                state = form.choose(client, ward_control, ward)
                archive.export(client, state, report, target, broader=broader)
            except Unavailable as error:
                archive.skip(target, str(error))
    except Unavailable as error:
        archive.skip(scope, str(error))


def archive_report(client, archive, election, report, variant, first_province=None, *, national=False):
    base_scope = {"report": report.key, **variant}
    try:
        radio, value, event = election.report_selection(report.title)
        response = election.post(client, event, {radio: value})
        start = Form(response)
        if national and report.key == "detailed-results":
            if len(start.exports.get("bulk", [])) != 1:
                start.exports["bulk"] = PublishedZipLinks(response, allow_catalog=True).candidates()
            archive.export(client, start, report, {**base_scope, "level": "bulk"}, formats=("bulk",))
            return
        if national and not report.province:
            archive.export(client, start, report, {**base_scope, "level": "N"})
            return
        province_control = start.control(report.province, "province")
        provinces = start.choices(province_control)
        if national and not first_province:
            national_options = start.choices(province_control, aggregate=True)
            if national_options:
                option = only(national_options, "national aggregate option was ambiguous")
                aggregate_page = start.choose(client, province_control, option)
                archive.export(client, aggregate_page, report, {**base_scope, "level": "N"})
        if not provinces:
            raise Unavailable("IEC offered no province choices for this report")
        if first_province:
            start_index = only([i for i, option in enumerate(provinces) if label(option[1]) == label(first_province)],
                               "IEC offered no unique matching province for resumption")
            provinces = provinces[start_index:]
    except Unavailable as error:
        archive.skip(base_scope, str(error))
        return
    for option in provinces:
        province_scope = {**base_scope, "province": option[1]}
        try:
            province = start.choose(client, province_control, option)
        except Unavailable as error:
            archive.skip(province_scope, str(error))
            continue
        try:
            municipality_control = province.control(report.municipality, "municipality")
        except Unavailable as error:
            archive.skip({**province_scope, "level": "M"}, str(error))
            municipality_control = None
        try:
            provincial = aggregate(client, province, municipality_control) if municipality_control else province
            archive.export(client, provincial, report, {**province_scope, "level": "P"})
        except Unavailable as error:
            archive.skip({**province_scope, "level": "P"}, str(error))
        if municipality_control is None:
            continue
        municipalities = province.choices(municipality_control)
        if not municipalities:
            archive.skip({**province_scope, "level": "M"}, "IEC offered no municipality choices")
        for option in municipalities:
            mun_scope = {**province_scope, "municipality": option[1]}
            try:
                municipality = province.choose(client, municipality_control, option)
                if report.ballot:
                    ballot_control = municipality.control(report.ballot, "ballot")
                    municipal = aggregate(client, municipality, ballot_control)
                else:
                    municipal = municipality
                archive.export(client, municipal, report, {**mun_scope, "level": "M"})
                archive_wards(client, archive, report, municipality, municipal, mun_scope)
            except Unavailable as error:
                archive.skip(mun_scope, str(error))


def fetch(output, operator, resume, election_key, first_report, first_province, only_report, first_ballot):
    archive = Archive(output, resume)
    client = Client(operator)
    national = election_key.startswith("national-")
    reports = NATIONAL_REPORTS if national else REPORTS
    start_index = next(i for i, item in enumerate(reports) if item.key == first_report) if first_report else 0
    selected_reports = [item for item in reports[start_index:] if not only_report or item.key == only_report]
    current = ""
    waiting_for_ballot = bool(first_ballot)
    try:
        client.load_robots()
        landing = Form(client.request(ELECTION_PAGES[election_key]))
        year = election_key.rsplit("-", 1)[1]
        choices = landing.election_options(year)
        if (first_province or first_ballot) and len(choices) != 1:
            raise Stop("scoped resumption requires a single election selector option")
        for control, selected, title in choices:
            check_text(title)
            election_form = Form(landing.post(client, control, {control: selected}))
            if election_form.fields.get(control) != selected:
                raise Stop(f"IEC form did not confirm the {year} election")
            election_variant = {"variant": title} if len(choices) > 1 else {}
            archive.outcome({"election": election_key, **election_variant}, status="selected")
            ballots = election_form.ballot_choices() if national else []
            for selected_ballot, event, ballot in ballots or [(None, None, None)]:
                if waiting_for_ballot and (not ballot or label(ballot) != label(first_ballot)):
                    continue
                if ballot:
                    check_text(ballot)
                ballot_form = election_form
                if selected_ballot and election_form.fields.get(NATIONAL_BALLOT) != selected_ballot:
                    if not event:
                        archive.skip({"variant": ballot}, "IEC did not provide the ballot postback")
                        continue
                    ballot_form = Form(election_form.post(client, event, {NATIONAL_BALLOT: selected_ballot}))
                    if ballot_form.fields.get(NATIONAL_BALLOT) != selected_ballot:
                        archive.skip({"variant": ballot}, "IEC did not confirm the selected ballot")
                        continue
                variant = {"variant": ballot} if ballot else election_variant
                resume_this_ballot = waiting_for_ballot or not first_ballot
                waiting_for_ballot = False
                for report in selected_reports if resume_this_ballot else reports:
                    current = report.key
                    archive.outcome({"report": current, **variant}, status="started")
                    archive_report(client, archive, ballot_form, report, variant,
                                   first_province if resume_this_ballot and report.key == first_report else None,
                                   national=national)
        if waiting_for_ballot:
            raise Stop("IEC did not confirm the ballot requested for resumption")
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
    plan_stage = stages.add_parser("plan", help="print the request plan without contacting the site")
    download = stages.add_parser("fetch", help="archive permitted public report exports")
    download.add_argument("--output", type=Path, required=True)
    download.add_argument("--resume", action="store_true", help="verify and reuse files after an interruption")
    selection = download.add_mutually_exclusive_group()
    selection.add_argument("--from-report", choices=[item.key for item in REPORTS],
                           help="resume at the first unfinished report")
    selection.add_argument("--only-report", choices=[item.key for item in REPORTS],
                           help="recover one report from an existing archive")
    download.add_argument("--from-province", help="resume the first unfinished report at a displayed province")
    download.add_argument("--from-ballot", help="resume at the first unfinished national ballot")
    download.add_argument("--operator", required=True, help="name for the User-Agent")
    for stage in (plan_stage, download):
        stage.add_argument("--election", choices=ELECTION_PAGES, default="municipal-2026")
    args = parser.parse_args()
    if args.stage == "plan":
        national = args.election.startswith("national-")
        geography = ("Use the ballot ZIP for detailed results. Archive national, province and municipality links "
                     "for the other reports where offered."
                     if national else "Post each province and municipality offered by the form. "
                     "Use its aggregate ward export where offered.")
        print(json.dumps({"election": args.election, "entry_page": ELECTION_PAGES[args.election],
                          "minimum_request_interval_seconds": 2, "targets": plan(args.election),
                          "geography": geography, "excluded_reports": ["Per-party results"],
                          "ward_reports": "Unavailable on the national form" if national else "Where offered"},
                         indent=2))
        return 0
    if (args.from_province or args.from_ballot) and not args.from_report:
        parser.error("province and ballot resumption require --from-report")
    if args.election.startswith("national-") and args.from_report and not args.from_ballot:
        parser.error("national report resumption requires --from-ballot")
    if (args.from_report or args.only_report) and not args.resume:
        parser.error("report resumption requires --resume")
    if not re.fullmatch(r"[A-Za-z][A-Za-z .-]{0,79}", args.operator):
        parser.exit(2, "The operator name must contain only letters, spaces, periods or hyphens.\n")
    try:
        return fetch(args.output, args.operator, args.resume, args.election,
                     args.from_report, args.from_province, args.only_report, args.from_ballot)
    except Stop as error:
        print(json.dumps({"status": "stopped", "reason": str(error)}))
        return 1
    except OSError:
        parser.exit(1, "The IEC archive could not be initialized or written.\n")


if __name__ == "__main__":
    raise SystemExit(main())
