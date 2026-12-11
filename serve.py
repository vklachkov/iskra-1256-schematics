# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "starlette==1.0.0",
#   "uvicorn==0.44.0",
#   "werkzeug==3.1.9",
#   "rapidfuzz==3.14.3",
#   "jinja2==3.1.6",
# ]
# ///

import json
import re
from argparse import ArgumentParser
from collections import defaultdict
from contextlib import asynccontextmanager
from functools import cache, lru_cache, partial
from mimetypes import guess_type
from pathlib import Path
from unicodedata import normalize as unicode_normalize

import uvicorn
from jinja2 import Environment, FileSystemLoader, select_autoescape
from rapidfuzz import process
from rapidfuzz.distance import DamerauLevenshtein
from starlette.applications import Starlette
from starlette.datastructures import Headers
from starlette.middleware.gzip import GZipMiddleware
from starlette.routing import Mount, Route
from starlette.staticfiles import StaticFiles
from starlette.templating import Jinja2Templates
from werkzeug.http import parse_accept_header


ROOT = Path(__file__).resolve().parent
METADATA = ROOT / "metadata"


# =============================================================================
# Schematic catalog
# =============================================================================

def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


catalog = read_json(METADATA / "catalog.json")
groups = catalog["files"]
filenames = {key: Path(path).name for key, path in catalog["pathsById"].items()}


# =============================================================================
# OCR indexing and search
# =============================================================================

SEARCH_TYPOS = {"оуз": "озу"}
OCR_DECORATIONS = str.maketrans("", "", "\u0304\u0305\u0332\u0333\u033f\u203e\u00af\ufe24\ufe25\ufe26")

board_code = re.compile(r"^[пp]\s*([0-9]+)(?!\w)")
boards = {title.split(maxsplit=1)[0].casefold(): title for title in groups}
word_pattern = re.compile(r"\w+")


def normalize(text):
    text = unicode_normalize("NFC", text.translate(OCR_DECORATIONS))
    return " ".join(text.casefold().replace("ё", "е").split())


def read_ocr(key):
    try:
        data = read_json(METADATA / "ocr" / f"{key}.json")
    except (OSError, ValueError):
        return {}
    blocks = data.get("blocks") if isinstance(data, dict) else None
    if not isinstance(blocks, list):
        return {}

    return {
        index: normalize(block["text"])
        for index, block in enumerate(blocks)
        if isinstance(block, dict) and isinstance(block.get("text"), str)
    }


normalized_titles = {title: normalize(title) for title in groups}
normalized_filenames = {key: normalize(filename) for key, filename in filenames.items()}


@cache
def search_index():
    ocr_texts = {key: read_ocr(key) for key in filenames}

    # Group titles and combined sheet text for fast substring checks across the catalog.
    texts = normalized_titles | {
        key: " ".join([filename, *ocr_texts[key].values()])
        for key, filename in normalized_filenames.items()
    }

    # Length -> word -> documents. Skip lengths outside the allowed edit distance.
    words_by_length = defaultdict(lambda: defaultdict(set))
    for document, text in texts.items():
        for word in set(word_pattern.findall(text)):
            if word.isalpha():
                words_by_length[len(word)][word].add(document)

    # Sheet ID -> word -> original OCR block indices, for highlighting without retokenizing.
    ocr_word_blocks = {}
    for key, blocks in ocr_texts.items():
        postings = defaultdict(list)
        for index, text in blocks.items():
            for word in set(word_pattern.findall(text)):
                if word.isalpha():
                    postings[word].append(index)
        ocr_word_blocks[key] = postings

    return ocr_texts, texts, words_by_length, ocr_word_blocks


@lru_cache(maxsize=256)
def literal_pattern(text):
    last_token = text.rsplit(maxsplit=1)[-1]
    start_boundary = r"(?<!\w)"
    end_boundary = r"(?!\w)"
    suffix = ""

    # Only the last word can be unfinished: "шина восп" matches "шина воспр 1".
    if len(last_token) >= 3 and last_token.isalpha():
        end_boundary = ""
    elif re.fullmatch(r"[0-9]+(?:\.[0-9]+)+", last_token):
        # A dotted number can gain digits (5.03 -> 5.032), but cannot start inside 3.5.032.
        suffix = r"[0-9]*"
        if last_token == text:
            start_boundary += r"(?<!\d\.)"

    # Keep both boundaries for other tokens so D1 does not match D10.
    return re.compile(f"{start_boundary}{re.escape(text)}{suffix}{end_boundary}")


@lru_cache(maxsize=256)
def term_matches(term):
    _, texts, words_by_length, _ = search_index()

    # Match from a token boundary; keep identifiers such as D1 exact.
    pattern = literal_pattern(term)
    matches = {document for document, text in texts.items() if term in text and pattern.search(text)}
    similar_words = set()

    # Only fall back to typos when no literal match exists in the catalog.
    if not matches and term.isalpha() and len(term) >= 4:
        distance = 1 if len(term) < 8 else 2

        # A word outside this length range needs more edits than we allow.
        for length in range(len(term) - distance, len(term) + distance + 1):
            words = words_by_length.get(length, {})
            similar = process.extract_iter(
                term,
                words.keys(),
                scorer=DamerauLevenshtein.distance,
                score_cutoff=distance,
            )
            # Keep both the documents for results and the words for OCR highlights.
            for word, _, _ in similar:
                similar_words.add(word)
                matches.update(words[word])

    return matches, similar_words


def matching_blocks(key, term, similar_words):
    ocr_texts, _, _, ocr_word_blocks = search_index()
    if similar_words:
        postings = ocr_word_blocks[key]
        return {index for word in similar_words for index in postings.get(word, ())}

    pattern = literal_pattern(term)
    return {index for index, text in ocr_texts[key].items() if term in text and pattern.search(text)}


def phrase_matches(phrase):
    ocr_texts, texts, _, _ = search_index()
    pattern = literal_pattern(phrase)
    titles = {title for title, text in normalized_titles.items() if pattern.search(text)}
    blocks = {
        key: {index for index, text in ocr_texts[key].items() if pattern.search(text)}
        for key, text in texts.items()
        if key in ocr_texts and phrase in text
    }
    files = {key for key, indices in blocks.items() if indices}
    files.update(key for key, text in normalized_filenames.items() if pattern.search(text))
    return titles, files, blocks


def canonical_alternative(alternative):
    alternative = board_code.sub(r"п\1", alternative.strip(), count=1)
    return " ".join(SEARCH_TYPOS.get(term, term) for term in alternative.split())


@lru_cache(maxsize=128)
def search(query):
    # An empty query shows the full catalog without highlights.
    if not query:
        return groups, {}

    results = defaultdict(set)
    highlights = defaultdict(set)

    # Combine results from alternatives such as "БОСГИ|ПЗУ" without duplicates.
    for alternative in dict.fromkeys(map(canonical_alternative, query.split("|"))):
        if not alternative:
            continue

        # A standalone board code selects only that group, regardless of OCR text.
        board = board_code.fullmatch(alternative)
        if board:
            title = boards.get(f"п{board[1]}")
            if title:
                results[title].update(groups[title])
            continue

        # A phrase must occur together in a title, filename, or single OCR block.
        if " " in alternative:
            titles, files, blocks = phrase_matches(alternative)
            leading_board = board_code.match(alternative)
            candidates = groups
            if leading_board:
                title = boards.get(f"п{leading_board[1]}")
                candidates = {title: groups[title]} if title else {}

            for title, ids in candidates.items():
                matched_ids = [key for key in ids if title in titles or key in files]
                results[title].update(matched_ids)
                for key in matched_ids:
                    highlights[key].update(blocks.get(key, ()))
            continue

        # A single term can match approximately. A group title match includes all its sheets.
        term = alternative
        matches, similar_words = term_matches(term)
        for title, ids in groups.items():
            results[title].update(key for key in ids if title in matches or key in matches)
        # Only text on the sheet itself can produce a highlight on the image.
        for key in filenames.keys() & matches:
            highlights[key].update(matching_blocks(key, term, similar_words))

    # Restore catalog order after merging the unordered result sets.
    sections = {
        title: [key for key in ids if key in results[title]]
        for title, ids in groups.items()
        if results[title]
    }

    return sections, {key: sorted(indices) for key, indices in highlights.items() if indices}


# =============================================================================
# Viewer page
# =============================================================================

MAX_QUERY_LENGTH = 160

templates = Jinja2Templates(env=Environment(
    loader=FileSystemLoader(ROOT / "web"),
    autoescape=select_autoescape(("html", "htm", "xml", "html.j2")),
))
ids_by_filename = {name: key for key, name in filenames.items()}
labels = {key: Path(name).stem for key, name in filenames.items()}


def viewer_page(request):
    query = normalize(request.query_params.get("q", "")[:MAX_QUERY_LENGTH])
    results, highlights = search(query)

    current = ids_by_filename.get(request.query_params.get("file"))
    previous = current if current and not any(current in ids for ids in results.values()) else None

    return templates.TemplateResponse(
        request,
        "index.html.j2",
        {
            "results": results,
            "labels": labels,
            "highlights": highlights,
            "previous": previous,
            "max_query_length": MAX_QUERY_LENGTH,
        },
        headers={"Cache-Control": "no-cache"},
    )


# =============================================================================
# HTTP routes and compression
# =============================================================================

public = StaticFiles(directory=ROOT)


async def public_file(request, filename):
    return await public.get_response(filename, request.scope)


routes = [
    Route(url, partial(public_file, filename=filename))
    for url, filename in (
        ("/index.css", "web/index.css"),
        ("/index.js", "web/index.js"),
        ("/catalog.json", "metadata/catalog.json"),
    )
]
routes.extend([
    Route("/", viewer_page),
    Route("/index.html", viewer_page),
    Mount("/ocr", StaticFiles(directory=METADATA / "ocr")),
])

if (ROOT / "schematic").is_dir():
    routes.append(Mount("/schematic", StaticFiles(directory=ROOT / "schematic")))

@asynccontextmanager
async def lifespan(_app):
    search_index()
    yield


site = Starlette(routes=routes, lifespan=lifespan)
compressed = GZipMiddleware(site, compresslevel=4)


async def app(scope, receive, send):
    if scope["type"] != "http":
        return await site(scope, receive, send)

    media_type, _ = guess_type(scope["path"])
    headers = Headers(scope=scope)
    if (media_type or "").startswith("image/") or "range" in headers:
        return await site(scope, receive, send)

    encodings = parse_accept_header(",".join(headers.getlist("accept-encoding")))
    gzip_headers = headers.mutablecopy()
    # Starlette checks for the word gzip without honoring quality values.
    gzip_headers["accept-encoding"] = "gzip" if encodings.quality("gzip") > 0 else "identity"
    await compressed({**scope, "headers": gzip_headers.raw}, receive, send)


# =============================================================================
# Command-line entry point
# =============================================================================


def main():
    parser = ArgumentParser(description="Serve the schematic viewer.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8081)
    args = parser.parse_args()

    uvicorn.run("serve:app", host=args.host, port=args.port, reload=True, reload_dirs=[ROOT])


if __name__ == "__main__":
    main()
