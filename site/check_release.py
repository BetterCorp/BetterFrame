"""Compare every published website file with the checkout, including the home page."""
import sys
import time
from pathlib import Path
from urllib.parse import quote
from urllib.request import Request, urlopen

dist = Path(__file__).resolve().parent / "dist"
production = "https://frame.betterportal.cloud"
origin = sys.argv[1] if len(sys.argv) > 1 else production


def verify():
    files = sorted(path for path in dist.rglob("*") if path.is_file())
    if dist / "index.html" not in files:
        raise ValueError("Missing site home page")
    for path in files:
        name = path.relative_to(dist).as_posix()
        url = origin + "/" + ("" if name == "index.html" else quote(name))
        request = Request(url, headers={"Cache-Control": "no-cache"})
        with urlopen(request, timeout=10) as response:
            if response.status != 200 or response.url != url or response.read() != path.read_bytes():
                raise ValueError(f"Unexpected response for {name}")
    print(f"Verified {len(files)} files at {origin}")


deadline = time.monotonic() + (300 if origin == production else 15)
while True:
    try:
        verify()
        break
    except (OSError, ValueError) as error:
        if time.monotonic() >= deadline:
            raise
        print(f"Waiting for website rollout ({error})", flush=True)
        time.sleep(8 if origin == production else 1)
