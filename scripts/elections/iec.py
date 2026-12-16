"""Offline IEC archive adapters. All citations use physical one-based rows unless marked rNcN."""
import csv
import hashlib
import io
import json
import re
from collections import Counter, defaultdict
from datetime import datetime
from pathlib import Path



class Refusal(ValueError):
    """Only static check labels and public aggregate counts go into a refusal."""


def check(ok, reason):
    if not ok:
        raise Refusal(reason)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def number(value):
    if isinstance(value, str) and re.fullmatch(r'\d{1,3}(,\d{3})+', value):
        value = value.replace(',', '')
    n = int(value)
    check(n >= 0 and float(value) == n, 'invalid count')
    return n


def norm(name):
    # IEC calculation markers for excess seats and forfeitures are not part of a party name.
    return ' '.join(name.upper().strip(' *').removesuffix(' (PF)').strip(' *').split())


def book(data):
    import xlrd
    return xlrd.open_workbook(file_contents=data, logfile=io.StringIO())


def cite(path, sha, sheet, location):
    return dict(file=path, sha256=sha, sheet=sheet, location=str(location))


def validate(contest):
    rows = contest['results']
    check(rows and sum(r['votes'] for r in rows) == contest['valid'], 'valid votes')
    check(contest['valid'] + contest['spoilt'] == contest['cast'], 'votes cast')
    check(len({(r.get('party'), r.get('candidate')) for r in rows}) == len(rows), 'duplicate result')
    if contest['seats'] is None:
        check(all(r['seats'] is None for r in rows), 'partial result')
    else:
        check(sum(r['seats'] for r in rows) == contest['seats'], 'seat total')
    for row in rows:
        check(row.get('party') or row.get('candidate'), 'missing identity')
        check(row['seats'] == row['allocated'], 'seat allocation')
        number(row['votes'])
        if row['seats'] is not None:
            number(row['seats'])
        ref = row['source']
        check(ref['file'] and re.fullmatch('[a-f0-9]{64}', ref['sha256'])
              and ref['sheet'] and ref['location'], 'citation')
    check(not re.search(r'(?<![a-zA-Z0-9])\d{13}(?![a-zA-Z0-9])', json.dumps(contest)), 'private number')


def by_elections(folder):
    files = sorted(folder.glob('*__ward-*.json'))
    check(len(files) == json.loads((folder / '_summary.json').read_text())['contests'], 'coverage')
    batches = {}
    for path in files:
        d = json.loads(path.read_bytes())
        day = datetime.strptime(d['date_slug'], '%d-%b-%Y').date().isoformat()
        key = 'by-' + d['by_election_id']
        batch = batches.setdefault(key, dict(id=key, kind='by-election', date=day, year=2021,
                                            name='IEC by-election ' + day, contests=[], events=[]))
        check(batch['date'] == day and path.stem == d['contest_key'], 'event identity')
        ward, filename, sha = d['ward_id'], d['source_file'], d['source_sha256']
        check(filename == Path(filename).name and filename.endswith('ward-' + ward + '.xls'), 'source')
        data = (folder.parent / 'raw' / filename).read_bytes()
        check(digest(data) == sha, 'by-election hash')
        sheet = book(data).sheet_by_name(d['sheet_name'])

        def value(cell):
            r, c = re.fullmatch(r'r(\d+)c(\d+)', cell).groups()
            return sheet.cell_value(int(r), int(c))

        def ref(cell):
            return cite(filename, sha, sheet.name, cell)

        empty = d['result_state'] == 'unavailable_empty_report'
        batch['events'].append(dict(code=ward, state=d['result_state'], source=ref(d['generation_timestamp']['cell'])))
        if empty:
            check(not d['candidates'] and not d['ward_totals'] and not d['winner'], 'empty report')
            continue
        check(d['reconciliation']['reconciled'] and all(d['reconciliation']['checks'].values()), 'unreconciled')
        hdr, totals, winner = d['header_block'], d['ward_totals'], d['winner']
        check(str(int(value(hdr['Ward']['cell']))) == ward, 'ward')
        registered = number(value(hdr['Total Registered Voters in Ward']['cell']))
        council = hdr['Municipality']['value'].split(' - ')[0]
        rows = []
        for candidate in d['candidates']:
            cell = candidate['votes_cell']
            votes = number(value(cell))
            check(votes == candidate['votes'], 'candidate votes')
            check(str(value(candidate['candidate_cell'])).strip() == candidate['candidate'], 'candidate')
            check(str(value(candidate['party_cell'])).strip() == (candidate['party'] or ''), 'candidate party')
            wins = candidate['candidate'] == winner['candidate'] and votes == winner['votes']
            rows.append(dict(candidate=candidate['candidate'], party=candidate['party'] or None, votes=votes,
                             seats=int(wins), allocated=int(wins), source=ref(cell), seat_source=ref(winner['votes_cell'])))
        check(str(value(winner['candidate_cell'])).strip() == winner['candidate'], 'declared winner')
        check(number(value(winner['votes_cell'])) == max(r['votes'] for r in rows) == winner['votes'], 'winner')
        valid, spoilt, cast = [number(value(totals[k + '_cell'])) for k in ['valid_votes','spoilt_ballots','votes_cast']]
        for field, result in [('valid_votes',valid),('spoilt_ballots',spoilt),('votes_cast',cast)]:
            check(sum(number(value(r[field+'_cell'])) for r in d['ward_summary'] if r['cell'] != totals['cell'])
                  == result, 'district sum')
        contest = dict(level='ward', code=ward, council=council, ballot='ward', results=rows,
                       seats=1, registered=registered, turnout=cast / registered, valid=valid,
                       spoilt=spoilt, cast=cast, source=ref(totals['cell']))
        validate(contest)
        batch['contests'].append(contest)
    return list(batches.values())


class Archive:
    def __init__(self, root):
        self.root = root
        self.hashes = {}
        for line in (root / 'SHA256SUMS').read_text().splitlines():
            sha, path = line.split('  ', 1)
            check(path not in self.hashes and '..' not in Path(path).parts and not path.startswith('/'), 'manifest')
            self.hashes[path] = sha

    def read(self, path):
        data = (self.root / path).read_bytes()
        check(digest(data) == self.hashes[path], 'archive hash')
        return data

    def sheet(self, path):
        s = book(self.read(path)).sheet_by_index(-1)
        return s, lambda r: cite(path, self.hashes[path], s.name, r + 1)


def find(s, label, last=False):
    hits = [(i, row.index(label)) for i in range(s.nrows) if label in (row := s.row_values(i))]
    check(hits, 'missing ' + label)
    return hits[-1 if last else 0]


def turnout(archive):
    result = {}
    for path in sorted(archive.hashes):
        if not path.startswith('voter-turnout/p/'):
            continue
        s, ref = archive.sheet(path)
        for i in range(s.nrows):
            row = s.row_values(i)
            if ' - ' in str(row[1]) and isinstance(row[6], float):
                result[row[1].split(' - ')[0]] = (number(row[6]), float(row[12]), ref(i))
    return result


def council_seats(s, ref):
    h, k = find(s, 'Party Name', True)
    end, _ = find(s, 'Total Party Seats', True)
    total, _ = find(s, 'Total Seats', True)
    cols = [i for i,v in enumerate(s.row_values(h)) if v != '']
    allocations, winners = {}, Counter()
    separate = 0
    for i in range(h+1, end):
        row = s.row_values(i)
        if not row[k]:
            continue
        party = norm(row[k])
        if row[cols[1]] == row[cols[3]] == '':
            # Older sheets exclude ward-only rows from the party-list subtotal.
            x = y = number(row[cols[2]])
            separate += y
            z = 0
        else:
            x, y, z = [number(row[c]) for c in cols[1:4]]
        check(x == y+z and party not in allocations, 'party seat split')
        allocations[party] = (x, y+z, ref(i))
        winners[party] = y
    check(sum(v[0] for v in allocations.values()) == separate + number(s.cell_value(end, cols[1])), 'party seats')
    ind, _ = find(s, 'Independents')
    seats = number(s.cell_value(ind, cols[2]))
    if seats:
        winners['INDEPENDENT'] = seats
        allocations['INDEPENDENT'] = (seats, seats, ref(ind))
    # Ward seats of parties without PR lists appear separately below Independents.
    for i in range(ind+1, total):
        row = s.row_values(i)
        if row[k] and row[cols[2]] != '':
            count = number(row[cols[2]])
            check(norm(row[k]) not in allocations, 'duplicate ward-only party')
            winners[norm(row[k])] = count
            allocations[norm(row[k])] = (count, count, ref(i))
    ward, pr, total_seats = [number(v) for v in s.row_values(total) if v != '' and v != 'Total Seats']
    check(ward + pr == total_seats == sum(v[0] for v in allocations.values()), 'council seats')
    return allocations, total_seats, winners, ref(total)


def council(archive, path, turn):
    s, ref = archive.sheet(path)
    code = next(str(v).split(' - ')[0] for v in s.row_values(find(s,'Municipality:')[0]) if ' - ' in str(v))
    seatpath = path.replace('results-summary/w/', 'seat-calculation-detail/m/').replace('/all-wards.xls', '.xls')
    seats, total, wards, seatref = council_seats(*archive.sheet(seatpath))
    head, k = find(s, 'Party Name')
    col = next(i for i,v in enumerate(s.row_values(head)) if 'Ward + PR)' in str(v))
    end, _ = find(s, 'Total Valid Votes')
    rows = []
    for i in range(head+2, end):
        name = s.cell_value(i,k)
        v = s.cell_value(i,col)
        if v in ('-', ''):
            continue
        x, allocated, sr = seats.pop(norm(name), (0,0,seatref))
        rows.append(dict(party=name, votes=number(v), seats=x, allocated=allocated, seat_source=sr, source=ref(i)))
    check(not any(x for x,_,_ in seats.values()), 'unmatched allocation')
    registered, rate, tr = turn[code]
    valid, spoilt, cast = [number(s.cell_value(end+j,col)) for j in range(3)]
    contest = dict(level='municipal', code=code, council=code, ballot='ward+pr', results=rows, seats=total,
                   registered=registered, turnout=rate, turnout_source=tr, valid=valid, spoilt=spoilt,
                   cast=cast, source=ref(end), seat_source=seatref)
    validate(contest)
    return contest, wards, [number(s.cell_value(end+j,4)) for j in range(3)]



def district(archive, path):
    s, ref = archive.sheet(path)
    a, sr = archive.sheet(path.replace('results-summary', 'seat-calculation-detail'))
    code = next(str(v).split(' - ')[0] for v in s.row_values(find(s,'Municipality:')[0]) if ' - ' in str(v))
    check(any(str(v).startswith(code+' - ') for v in a.row_values(find(a,'Municipality:')[0])), 'district code')
    last, _ = find(a,'Total Valid Votes', True)
    head, _ = find(a,'Party Name')
    allocations = {}
    for i in range(head+1,last):
        row = a.row_values(i)
        check(number(row[7])+number(row[14]) == number(row[15]), 'district rounds')
        allocations[norm(row[0])] = (number(row[3]), number(row[15]), sr(i))
    total = number(a.cell_value(last+1,15))
    check(total == number(a.cell_value(19,6)), 'district seats')
    end, k = find(s, 'Total Valid Votes')
    valid, spoilt = number(s.cell_value(end,9)), number(s.cell_value(end+1,9))
    calculated = number(a.cell_value(last,3))
    check(valid == calculated, f'{code} district valid {valid} vs {calculated}')
    rows = []
    for i in range(find(s,'Party Name')[0]+1,end):
        party = s.cell_value(i,k)
        votes, seats, seatref = allocations.pop(norm(party))
        check(votes == number(s.cell_value(i,9)), 'district party votes')
        rows.append(dict(party=party, votes=votes, seats=seats, allocated=seats, source=ref(i), seat_source=seatref))
    check(not allocations, 'district parties')
    contest = dict(level='district', code=code, ballot='dc40', results=rows, seats=total,
                   valid=valid, spoilt=spoilt, cast=valid+spoilt, source=ref(end), seat_source=sr(last+1))
    validate(contest)
    return contest


def detail(archive, src):
    data = archive.read(src)
    reader = csv.reader(io.StringIO(data.decode('utf-16' if data.startswith(b'\xff\xfe') else 'utf-8-sig')))
    check(next(reader)[6:10] == ['BallotType','SpoiltVotes','PartyName','TotalValidVotes'], 'csv header')
    for row in reader:
        if row and row[6] == 'Ward':
            yield reader.line_num, row


def feasible(options, remaining):
    owners = {}
    def place(ward, visited):
        for party in sorted(options[ward]):
            for i in range(remaining[party]):
                slot = (party,i)
                if slot in visited:
                    continue
                visited.add(slot)
                if slot not in owners or place(owners[slot], visited):
                    owners[slot] = ward
                    return True
        return False
    return all(place(w,set()) for w in options)


def ward_rows(archive, path, council_code, expected, totals, province):
    src = path.replace('results-summary','detailed-results')[:-3]+'csv'
    records = province.pop(council_code)
    if src not in archive.hashes:
        src = 'detailed-results/p/' + path.split('/')[2] + '.csv'
        records_to_use = records
    else:
        records_to_use = detail(archive, src)
    reference = Counter()
    for _, row in records:
        reference[row[2], row[8].strip()] += number(row[9])
    counts_by_party = Counter()
    votes, districts, locations = defaultdict(Counter), defaultdict(dict), defaultdict(list)
    for line, row in records_to_use:
        counts_by_party[row[2], row[8].strip()] += number(row[9])
        check(row[1].split(' - ')[0] == council_code, 'wrong municipality')
        ward, vd, party = row[2].removeprefix('Ward '), row[3], row[8].strip()
        check(re.fullmatch('[0-9]{8}', ward), 'ward code')
        counts = number(row[5]), number(row[7])
        check(districts[ward].setdefault(vd, counts) == counts, 'polling station totals')
        votes[ward][party] += number(row[9])
        locations[ward,party].append(line)
    check(reference == counts_by_party, 'province party votes')
    check(len(votes) == sum(expected.values()), 'ward count')
    possibilities = {}
    contests = []
    for ward, parties in votes.items():
        registered = sum(x[0] for x in districts[ward].values())
        spoilt = sum(x[1] for x in districts[ward].values())
        valid = sum(parties.values())
        rows = []
        for party, count in parties.items():
            loc = ','.join(map(str, locations[ward,party]))
            win = 0
            rows.append(dict(party=party, votes=count, seats=win, allocated=win,
                             source=cite(src, archive.hashes[src], 'CSV', loc)))
        source = cite(src, archive.hashes[src], 'CSV', ','.join(str(i) for i in sorted(
            n for party in parties for n in locations[ward,party])))
        contest = dict(level='ward', code=ward, council=council_code, ballot='ward', results=rows,
                       seats=1, registered=registered, valid=valid, spoilt=spoilt, cast=valid+spoilt, source=source)
        # INDEPENDENT is an aggregate. It can mask several candidates. Never assign
        # a tied or pooled plurality until the official party seat totals force it.
        top = max((v for p,v in parties.items() if norm(p) != 'INDEPENDENT'), default=0)
        possibilities[ward] = {norm(p) for p,v in parties.items() if v >= top}
        contests.append(contest)
    actual = [sum(c[k] for c in contests) for k in ('valid','spoilt','cast')]
    check(actual == totals, f'{council_code} ward valid/spoilt/cast {actual} vs {totals}')
    remaining = expected.copy()
    while possibilities:
        before = len(possibilities)
        for ward, options in list(possibilities.items()):
            possible = [p for p in options if remaining[p] > 0]
            check(possible, 'ward allocation conflict')
            if len(possible)==1:
                winner = possible[0]
                remaining[winner] -= 1
                del possibilities[ward]
                c = next(c for c in contests if c['code']==ward)
                row = next(r for r in c['results'] if norm(r['party']) == winner)
                row['seats'] = row['allocated'] = 1
                validate(c)
        if len(possibilities)==before:
            # Several pooled independent rows may admit multiple consistent maps.
            # Verify a complete matching but never publish an arbitrary assignment.
            check(feasible(possibilities, remaining), 'inconsistent ward seats')
            for c in contests:
                if c['code'] in possibilities:
                    c['seats'] = None
                    for r in c['results']:
                        r['seats'] = r['allocated'] = None
                    validate(c)
            break
    check(sum(remaining.values()) == len(possibilities), 'ward seats by party')
    return contests


DATES = {2026:'2026-11-04', 2021:'2021-11-01', 2016:'2016-08-03', 2011:'2011-05-18'}


def municipal(root, year):
    archive = Archive(root)
    turns = turnout(archive)
    contests = []
    province, previous = {}, None
    for path in sorted(archive.hashes):
        if path.startswith('results-summary/w/'):
            area = path.split('/')[2]
            if previous != area:
                check(not province, 'unmatched municipality')
                previous = area
                province = defaultdict(list)
                for line, row in detail(archive, 'detailed-results/p/'+area+'.csv'):
                    province[row[1].split(' - ')[0]].append((line, row))
            local, wards, totals = council(archive, path, turns)
            contests.append(local)
            children = ward_rows(archive, path, local['code'], wards, totals, province)
            for ward in children:
                ward['seat_source'] = dict(local['seat_source'],location='Ward Seats column through row '+local['seat_source']['location'])
            contests.extend(children)
        if path.startswith('results-summary/m/'):
            contests.append(district(archive, path))
    check(not province, 'unmatched municipality')
    check(sum(c['level']=='district' for c in contests) == (0 if year==2011 else 44), 'district coverage')
    check(sum(c['level']=='municipal' for c in contests) == (234 if year==2011 else 213), 'council coverage')
    return dict(id=f'municipal-{year}', kind='municipal', date=DATES[year], year=year,
                name=f'{year} Local Government Elections', contests=contests, events=[])



NATIONAL_DATES = {2009:'2009-04-22', 2014:'2014-05-07', 2019:'2019-05-08', 2024:'2024-05-29'}


def national(root, year):
    from zipfile import ZipFile
    archive = Archive(root)
    path = 'detailed-results/bulk/national.zip'
    with ZipFile(io.BytesIO(archive.read(path))) as z:
        member, = z.namelist()
        raw = z.read(member)
    reader = csv.reader(io.TextIOWrapper(io.BytesIO(raw), encoding='latin1' if year<2024 else 'utf-8-sig', newline=''))
    header = next(reader)
    col, vc = (5,8) if year <= 2014 else (-3,-2)
    check('PART' in header[col].upper() and 'VOTE' in header[vc].upper(), 'national layout')
    votes, locations = Counter(), defaultdict(list)
    station_totals, station_votes = {}, Counter()
    for row in reader:
        if not row:
            continue
        if year <= 2014 and row[0].endswith('PROVINCIAL ELECTION'):
            continue
        check(year>2014 or row[0].endswith('NATIONAL ELECTION'), 'ballot type')
        name = norm(row[col])
        if year == 2019 and not name:
            check(number(row[vc]) == 0, 'unnamed votes')
            continue
        if year >= 2019:
            station = (row[0], row[2])
            values = (number(row[-4]), number(row[-5]))
            check(station_totals.setdefault(station,values)==values, 'station metadata')
            station_votes[station] += number(row[vc])
        votes[name] += number(row[vc])
        locations[name].append(str(reader.line_num))
    check(all(station_votes[k]==v[0] for k,v in station_totals.items()), 'station valid')
    s, ref = archive.sheet('seat-calculation-detail/n/national.xls')
    first, pc, sc = {2009:(17,2,48),2014:(17,1,47),2019:(62,0,11),2024:(18,2,41)}[year]
    rows = []
    for i in range(first,s.nrows-1):
        party = norm(s.cell_value(i,pc))
        allocated = number(s.cell_value(i,sc))
        if party not in votes and allocated == 0 and year == 2024:
            # The 2024 seat sheet also contains regional-only entrants.
            continue
        check(party in votes, 'national party mismatch')
        rows.append(dict(party=party, votes=votes.pop(party), seats=allocated, allocated=allocated,
                         source=cite(path,archive.hashes[path],member,','.join(locations[party])), seat_source=ref(i)))
    check(not votes and number(s.cell_value(s.nrows-1,sc)) == 400, 'national coverage')
    b, br = archive.sheet('spoilt-votes/n/national.xls')
    if year == 2024:
        # National Total combines national and regional ballots after the reform.
        indices = [i for i in range(b.nrows) if b.cell_value(i,8)=='National']
        cast, spoilt = [sum(number(b.cell_value(i,c)) for i in indices) for c in (12,16)]
        source = dict(br(indices[0]),location=','.join(str(i+1) for i in indices))
    else:
        i, _ = find(b, 'National Total')
        cast, spoilt = number(b.cell_value(i,13)), number(b.cell_value(i,17))
        source = br(i)
    if station_totals:
        station_valid, station_spoilt = map(sum,zip(*station_totals.values()))
        check((station_valid,station_spoilt)==(cast-spoilt,spoilt),
              f'national valid/spoilt {station_valid}/{station_spoilt} vs {cast-spoilt}/{spoilt}')
    t, tr = archive.sheet('voter-turnout/n/national.xls')
    i = t.nrows-1
    contest = dict(level='national', code='ZA', ballot='national', results=rows, seats=400,
                   registered=number(t.cell_value(i,8)), turnout=float(t.cell_value(i,16).strip(' %'))/100,
                   turnout_source=tr(i), valid=cast-spoilt, spoilt=spoilt, cast=cast, source=source)
    validate(contest)
    return dict(id=f'national-{year}', kind='national', date=NATIONAL_DATES[year], year=year,
                name=f'{year} National Elections', contests=[contest], events=[])
