"""The frozen R0 relevance rule in Python, identical to the SQL in r0-run.sql: the title starts
with the question's document (case-insensitive; '_' in a LIKE pattern matches any character)
and the whitespace-normalised text contains the answer, or matches answer_regex (case-insensitive)."""
import re

def _prefix(doc):
    return re.compile("".join("." if ch == "_" else re.escape(ch) for ch in doc), re.I | re.S)

def relevant(q, title, content):
    if not _prefix(q["document"]).match(title or ""):
        return False
    text = re.sub(r"\s+", " ", content or "")
    if "answer" in q and q["answer"].lower() in text.lower():
        return True
    return "answer_regex" in q and re.search(q["answer_regex"], text, re.I) is not None
