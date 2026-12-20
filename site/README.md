# BetterFrame website

Edit the static pages and assets in `dist/`. The Caddy image serves only that directory on port 8080.

From the repository root, build and test locally with

```sh
docker build -t betterframe-site:local site
docker run --rm -d --name betterframe-site-test -p 127.0.0.1:8080:8080 betterframe-site:local
python3 site/check_release.py http://127.0.0.1:8080
docker stop betterframe-site-test
```

Pushes to `master` that change `site/` or `.github/workflows/site.yml` trigger the website workflow. It tests the container, skips superseded revisions, calls the website-only Easy1 deployment hook and checks every published file at [frame.betterportal.cloud](https://frame.betterportal.cloud/).

Easy1 builds the `/site` directory from the current `master` branch. Run the workflow manually on `master` to retry. To roll back, revert the affected site changes on `master` and let the workflow redeploy. Website deployments are independent of BetterFrame application releases.
