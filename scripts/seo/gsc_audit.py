#!/usr/bin/env python3
"""
Google Search Console (GSC) Audit & SEO Intelligence Tool for Ewanbot
======================================================================
Queries live search performance, quick-win CTR opportunities, sitemaps,
and URL Inspection status for `sc-domain:ewanbot.com`.

Usage (run using the installed Google API venv):
    E:\\stokscan_AI\\venv\\Scripts\\python.exe scripts/seo/gsc_audit.py
    E:\\stokscan_AI\\venv\\Scripts\\python.exe scripts/seo/gsc_audit.py --action queries --days 90
    E:\\stokscan_AI\\venv\\Scripts\\python.exe scripts/seo/gsc_audit.py --action pages --days 90
    E:\\stokscan_AI\\venv\\Scripts\\python.exe scripts/seo/gsc_audit.py --action wins --days 90
    E:\\stokscan_AI\\venv\\Scripts\\python.exe scripts/seo/gsc_audit.py --action sitemaps
    E:\\stokscan_AI\\venv\\Scripts\\python.exe scripts/seo/gsc_audit.py --action inspect
    E:\\stokscan_AI\\venv\\Scripts\\python.exe scripts/seo/gsc_audit.py --action submit-sitemap
"""

import os
import sys
import json
import argparse
from datetime import datetime, timedelta

try:
    from google.oauth2 import service_account
    from googleapiclient.discovery import build
except ImportError:
    print("Error: Missing Google API libraries. Run with E:\\stokscan_AI\\venv\\Scripts\\python.exe or install google-api-python-client google-auth.")
    sys.exit(1)

sys.stdout.reconfigure(encoding="utf-8")

DEFAULT_SITE_URL = "sc-domain:ewanbot.com"
CANONICAL_ORIGIN = "https://www.ewanbot.com"
SCOPES = [
    "https://www.googleapis.com/auth/webmasters.readonly",
    "https://www.googleapis.com/auth/webmasters",
]

INSPECT_PATHS = [
    "/",
    "/compounds",
    "/compare",
    "/calculator",
    "/market-index",
    "/areas/new-cairo",
    "/areas/sheikh-zayed",
    "/areas/north-coast",
]


def find_credentials():
    env_path = os.environ.get("GSC_CREDENTIALS_PATH")
    if env_path and os.path.exists(env_path):
        return env_path

    repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
    candidates = [
        os.path.join(repo_root, "gsc-service-account.json"),
        r"E:\stokscan_AI\scripts\gsc_service_account.json",
    ]
    for path in candidates:
        if os.path.exists(path):
            return path
    return None


def get_gsc_service():
    cred_file = find_credentials()
    if not cred_file:
        raise FileNotFoundError(
            "GSC service account credentials JSON not found. Set GSC_CREDENTIALS_PATH or ensure E:\\stokscan_AI\\scripts\\gsc_service_account.json exists."
        )
    creds = service_account.Credentials.from_service_account_file(cred_file, scopes=SCOPES)
    return build("searchconsole", "v1", credentials=creds), cred_file


def fetch_search_analytics(service, site_url, days=28, dimensions=None, row_limit=30):
    end_date = datetime.now().date()
    start_date = end_date - timedelta(days=days)
    body = {
        "startDate": str(start_date),
        "endDate": str(end_date),
        "rowLimit": row_limit,
    }
    if dimensions:
        body["dimensions"] = dimensions
    resp = service.searchanalytics().query(siteUrl=site_url, body=body).execute()
    return resp.get("rows", []), str(start_date), str(end_date)


def fetch_sitemaps(service, site_url):
    return service.sitemaps().list(siteUrl=site_url).execute().get("sitemap", [])


def inspect_urls(service, site_url):
    results = []
    for path in INSPECT_PATHS:
        url = f"{CANONICAL_ORIGIN}{path}"
        res = service.urlInspection().index().inspect(
            body={"inspectionUrl": url, "siteUrl": site_url}
        ).execute()
        idx = res.get("inspectionResult", {}).get("indexStatusResult", {})
        results.append({
            "url": url,
            "verdict": idx.get("verdict"),
            "coverageState": idx.get("coverageState"),
            "lastCrawlTime": idx.get("lastCrawlTime"),
            "userCanonical": idx.get("userCanonical"),
            "googleCanonical": idx.get("googleCanonical"),
        })
    return results


def main():
    parser = argparse.ArgumentParser(description="Google Search Console SEO Audit Tool for Ewanbot")
    parser.add_argument(
        "--action",
        choices=["summary", "queries", "pages", "wins", "sitemaps", "inspect", "submit-sitemap"],
        default="summary",
    )
    parser.add_argument("--days", type=int, default=28, help="Historical days to query (default: 28)")
    parser.add_argument("--limit", type=int, default=30, help="Row limit for queries/pages (default: 30)")
    parser.add_argument("--site", default=DEFAULT_SITE_URL, help=f"GSC property (default: {DEFAULT_SITE_URL})")
    parser.add_argument("--json", action="store_true", help="Output raw JSON")
    args = parser.parse_args()

    service, cred_path = get_gsc_service()

    if args.action == "submit-sitemap":
        feedpath = f"{CANONICAL_ORIGIN}/sitemap.xml"
        service.sitemaps().submit(siteUrl=args.site, feedpath=feedpath).execute()
        sitemaps = fetch_sitemaps(service, args.site)
        if args.json:
            print(json.dumps({"submitted": feedpath, "sitemaps": sitemaps}, ensure_ascii=False, indent=2))
            return
        print(f"Submitted sitemap: {feedpath}")
        for sm in sitemaps:
            print(f"  - {sm.get('path')} | LastDownloaded: {sm.get('lastDownloaded')} | Errors: {sm.get('errors', 0)}")
        return

    if args.action == "sitemaps":
        sitemaps = fetch_sitemaps(service, args.site)
        if args.json:
            print(json.dumps(sitemaps, ensure_ascii=False, indent=2))
            return
        print(f"=== SITEMAPS FOR {args.site} ===")
        for sm in sitemaps:
            print(f"  - {sm.get('path')} | LastDownloaded: {sm.get('lastDownloaded')} | Errors: {sm.get('errors', 0)} | Warnings: {sm.get('warnings', 0)} | Contents: {sm.get('contents')}")
        return

    if args.action == "inspect":
        results = inspect_urls(service, args.site)
        if args.json:
            print(json.dumps(results, ensure_ascii=False, indent=2))
            return
        print(f"=== URL INSPECTION FOR {args.site} ===")
        for r in results:
            print(f"  {r['url']}")
            print(f"    verdict={r['verdict']} | coverage={r['coverageState']} | lastCrawl={r['lastCrawlTime']} | canon={r['googleCanonical']}")
        return

    if args.action == "queries":
        rows, s_dt, e_dt = fetch_search_analytics(service, args.site, days=args.days, dimensions=["query"], row_limit=args.limit)
        if args.json:
            print(json.dumps(rows, ensure_ascii=False, indent=2))
            return
        print(f"=== TOP QUERIES ({s_dt} to {e_dt}) ===")
        for r in rows:
            q = r.get("keys", [""])[0]
            print(f"  impr={r['impressions']:>4} | clicks={r['clicks']:>2} | ctr={r['ctr']*100:>5.1f}% | pos={r['position']:>5.1f} | {q}")
        return

    if args.action == "pages":
        rows, s_dt, e_dt = fetch_search_analytics(service, args.site, days=args.days, dimensions=["page"], row_limit=args.limit)
        if args.json:
            print(json.dumps(rows, ensure_ascii=False, indent=2))
            return
        print(f"=== TOP PAGES ({s_dt} to {e_dt}) ===")
        for r in rows:
            p = r.get("keys", [""])[0]
            print(f"  impr={r['impressions']:>4} | clicks={r['clicks']:>2} | ctr={r['ctr']*100:>5.1f}% | pos={r['position']:>5.1f} | {p}")
        return

    if args.action == "wins":
        q_rows, _, _ = fetch_search_analytics(service, args.site, days=args.days, dimensions=["query"], row_limit=100)
        p_rows, _, _ = fetch_search_analytics(service, args.site, days=args.days, dimensions=["page"], row_limit=100)
        q_wins = sorted(
            [r for r in q_rows if r.get("impressions", 0) >= 2 and r.get("position", 99) <= 20],
            key=lambda x: -x.get("impressions", 0),
        )
        p_wins = sorted(
            [r for r in p_rows if r.get("impressions", 0) >= 2 and r.get("position", 99) <= 20],
            key=lambda x: -x.get("impressions", 0),
        )
        if args.json:
            print(json.dumps({"query_wins": q_wins, "page_wins": p_wins}, ensure_ascii=False, indent=2))
            return
        print("=== QUICK-WIN KEYWORDS (impr >= 2, pos <= 20) ===")
        for r in q_wins:
            print(f"  impr={r['impressions']:>3} | clicks={r['clicks']:>2} | pos={r['position']:>5.1f} | {r['keys'][0]}")
        print("\n=== QUICK-WIN PAGES (impr >= 2, pos <= 20) ===")
        for r in p_wins:
            print(f"  impr={r['impressions']:>3} | clicks={r['clicks']:>2} | pos={r['position']:>5.1f} | {r['keys'][0]}")
        return

    # Default: Executive Summary
    tot_rows, s_dt, e_dt = fetch_search_analytics(service, args.site, days=args.days, dimensions=None, row_limit=1)
    daily_rows, _, _ = fetch_search_analytics(service, args.site, days=args.days, dimensions=["date"], row_limit=60)
    q_rows, _, _ = fetch_search_analytics(service, args.site, days=args.days, dimensions=["query"], row_limit=15)
    p_rows, _, _ = fetch_search_analytics(service, args.site, days=args.days, dimensions=["page"], row_limit=15)
    sitemaps = fetch_sitemaps(service, args.site)

    if args.json:
        print(json.dumps({
            "site": args.site,
            "period": f"{s_dt} to {e_dt}",
            "totals": tot_rows[0] if tot_rows else {},
            "daily": daily_rows,
            "top_queries": q_rows,
            "top_pages": p_rows,
            "sitemaps": sitemaps,
        }, ensure_ascii=False, indent=2))
        return

    print("================================================================")
    print(f"  GOOGLE SEARCH CONSOLE REPORT - {args.site}")
    print(f"  Period: {s_dt} to {e_dt} ({args.days} days)")
    print(f"  Credentials: {os.path.basename(cred_path)}")
    print("================================================================")
    if tot_rows:
        t = tot_rows[0]
        print(f"Totals: clicks={t['clicks']} | impressions={t['impressions']} | ctr={t['ctr']*100:.2f}% | avg_pos={t['position']:.2f}")
    else:
        print("Totals: no search analytics rows yet")

    print("\nRecent Daily Trend (last 10 days with data):")
    for r in daily_rows[-10:]:
        print(f"  {r['keys'][0]}: clicks={r['clicks']}, impr={r['impressions']}, pos={r['position']:.1f}")

    print("\nTop 15 Queries:")
    for r in q_rows:
        print(f"  impr={r['impressions']:>3} | clicks={r['clicks']:>2} | pos={r['position']:>5.1f} | {r['keys'][0]}")

    print("\nTop 15 Pages:")
    for r in p_rows:
        print(f"  impr={r['impressions']:>3} | clicks={r['clicks']:>2} | pos={r['position']:>5.1f} | {r['keys'][0]}")

    print("\nSitemaps:")
    for sm in sitemaps:
        print(f"  - {sm.get('path')} | LastDownloaded: {sm.get('lastDownloaded')} | Errors: {sm.get('errors', 0)} | Contents: {sm.get('contents')}")


if __name__ == "__main__":
    main()
