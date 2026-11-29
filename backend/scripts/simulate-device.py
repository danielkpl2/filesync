#!/usr/bin/env python3
"""
Simulates a mobile device against a running backend (Python stdlib only):
device login -> manifest -> create upload job -> start -> presigned part URLs ->
PUT parts directly to S3 -> ack -> complete. Useful for testing the backend and
dashboard before the mobile app exists.

Example:
  python3 scripts/simulate-device.py --password 'ChangeMe-Immediately-2026!' --files 2 --size-mb 12
  python3 scripts/simulate-device.py --password ... --no-upload        # only report inventory
  python3 scripts/simulate-device.py --password ... --stop-after-parts 1  # leave an upload in progress
"""
import argparse
import json
import os
import sys
import urllib.error
import urllib.request
import uuid


def call(base, method, path, body=None, token=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(base + path, data=data, method=method)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req) as r:
            raw = r.read()
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as e:
        sys.exit(f"{method} {path} -> HTTP {e.code}: {e.read().decode(errors='replace')}")


def put_part(url, payload):
    req = urllib.request.Request(url, data=payload, method="PUT")
    with urllib.request.urlopen(req) as r:
        return r.headers.get("ETag")


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--api", default="http://localhost:5080")
    p.add_argument("--password", default=os.environ.get("APP_PASSWORD"), required=os.environ.get("APP_PASSWORD") is None)
    p.add_argument("--device-id", default="sim-" + uuid.uuid4().hex[:8])
    p.add_argument("--device-name", default="Simulated device")
    p.add_argument("--platform", default="android", choices=["android", "ios"])
    p.add_argument("--files", type=int, default=1)
    p.add_argument("--size-mb", type=float, default=12)
    p.add_argument("--no-upload", action="store_true", help="only report the inventory")
    p.add_argument("--stop-after-parts", type=int, default=None, help="upload only N parts, leave job in progress")
    a = p.parse_args()

    login = call(a.api, "POST", "/api/auth/device-login", {
        "password": a.password, "deviceId": a.device_id, "deviceName": a.device_name,
        "platform": a.platform, "appVersion": "sim-1.0",
    })
    token = login["accessToken"]
    print(f"Logged in as {a.device_id}")

    size = int(a.size_mb * 1024 * 1024)
    files = [{
        "id": f"file-{i + 1}", "filename": f"sim-{i + 1}.bin", "relativePath": f"test-files/sim-{i + 1}.bin",
        "sizeBytes": size, "mimeType": "application/octet-stream", "status": "queued", "isPresentLocally": True,
    } for i in range(a.files)]
    call(a.api, "PUT", f"/api/devices/{a.device_id}/manifest", {
        "scanId": "scan-" + uuid.uuid4().hex[:8], "isFinalBatch": True,
        "syncMode": "manual", "connectivityPolicy": "wifi-only", "files": files,
    }, token)
    print(f"Reported {len(files)} file(s) of {a.size_mb} MB")
    if a.no_upload:
        return

    for f in files:
        content = os.urandom(size)
        job = call(a.api, "POST", "/api/uploads", {
            "deviceId": a.device_id, "fileId": f["id"], "filename": f["filename"],
            "sizeBytes": size, "mimeType": f["mimeType"],
        }, token)
        start = call(a.api, "POST", f"/api/uploads/{job['jobId']}/start", None, token)
        part_size, count = start["partSizeBytes"], start["partCount"]
        urls = call(a.api, "POST", f"/api/uploads/{job['jobId']}/parts/urls", {}, token)["parts"]
        print(f"{f['filename']}: job {job['jobId']}, {count} part(s) of {part_size} bytes -> {start['objectKey']}")

        for part in urls:
            n = part["partNumber"]
            if a.stop_after_parts is not None and n > a.stop_after_parts:
                print(f"  stopping after {a.stop_after_parts} part(s); job left in progress")
                break
            put_part(part["url"], content[(n - 1) * part_size: n * part_size])
            r = call(a.api, "POST", f"/api/uploads/{job['jobId']}/parts/{n}/ack", {}, token)
            print(f"  part {n}/{count} uploaded, durable progress {r['job']['progress']:.0%}")
        else:
            done = call(a.api, "POST", f"/api/uploads/{job['jobId']}/complete", None, token)
            print(f"  {done['status']} ({done['uploadedBytes']} bytes verified in S3)")


if __name__ == "__main__":
    main()
