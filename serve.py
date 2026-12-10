# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "starlette==1.0.0",
#   "uvicorn==0.44.0",
#   "werkzeug==3.1.9",
# ]
# ///

from argparse import ArgumentParser
from functools import partial
from mimetypes import guess_type
from pathlib import Path

import uvicorn
from starlette.applications import Starlette
from starlette.datastructures import Headers
from starlette.middleware.gzip import GZipMiddleware
from starlette.routing import Mount, Route
from starlette.staticfiles import StaticFiles
from werkzeug.http import parse_accept_header

ROOT = Path(__file__).resolve().parent
public = StaticFiles(directory=ROOT)


async def public_file(request, filename):
    return await public.get_response(filename, request.scope)


routes = [
    Route(url, partial(public_file, filename=filename))
    for url, filename in (
        ("/", "index.html"),
        ("/index.html", "index.html"),
        ("/index.css", "index.css"),
        ("/index.js", "index.js"),
        ("/files.js", "files.js"),
    )
]
for directory in ("ocr", "schematic"):
    if (ROOT / directory).is_dir():
        routes.append(Mount(f"/{directory}", StaticFiles(directory=ROOT / directory)))

site = Starlette(routes=routes)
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


def main():
    parser = ArgumentParser(description="Serve the schematic viewer.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8081)
    args = parser.parse_args()
    uvicorn.run("serve:app", host=args.host, port=args.port, reload=True, reload_dirs=[ROOT])


if __name__ == "__main__":
    main()
