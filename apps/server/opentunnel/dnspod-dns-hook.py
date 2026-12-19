#!/usr/bin/env python3
"""DNSPod DNS-01 exec hook for OpenTunnel Server (zero third-party dependencies).

Usage: dnspod-dns-hook.py create|delete <fqdn> <value>
Environment: TENCENTCLOUD_SECRET_ID, TENCENTCLOUD_SECRET_KEY, DNSPOD_DOMAIN,
optional DNSPOD_TTL (default 600), optional DNSPOD_RECORD_LINE (default "默认").
"""

from __future__ import annotations

import datetime
import hashlib
import hmac
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

API_HOST = "dnspod.tencentcloudapi.com"
API_ENDPOINT = "https://dnspod.tencentcloudapi.com"
SERVICE = "dnspod"
VERSION = "2021-03-23"
CONTENT_TYPE = "application/json; charset=utf-8"
HTTP_TIMEOUT_SECONDS = 15
MAX_ERROR_CHARS = 300
LABEL_RE = re.compile(r"^[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?$")
DOMAIN_LABEL_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$")
VALUE_RE = re.compile(r"^[A-Za-z0-9_./+=-]{1,1024}$")


class HookError(Exception):
    pass


class ApiError(HookError):
    pass


def _hmac_sha256(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


def tc3_authorization(
    secret_id: str,
    secret_key: str,
    host: str,
    action: str,
    payload: bytes,
    timestamp: int,
) -> str:
    """Build the Tencent Cloud TC3-HMAC-SHA256 Authorization header."""
    date = datetime.datetime.fromtimestamp(timestamp, tz=datetime.timezone.utc).strftime("%Y-%m-%d")
    canonical_headers = (
        f"content-type:{CONTENT_TYPE}\n"
        f"host:{host}\n"
        f"x-tc-action:{action.lower()}\n"
    )
    signed_headers = "content-type;host;x-tc-action"
    hashed_payload = hashlib.sha256(payload).hexdigest()
    canonical_request = (
        "POST\n/\n\n"
        f"{canonical_headers}\n"
        f"{signed_headers}\n"
        f"{hashed_payload}"
    )
    key_scope = f"{date}/{SERVICE}/tc3_request"
    string_to_sign = (
        "TC3-HMAC-SHA256\n"
        f"{timestamp}\n"
        f"{key_scope}\n"
        f"{hashlib.sha256(canonical_request.encode('utf-8')).hexdigest()}"
    )
    secret_date = _hmac_sha256(("TC3" + secret_key).encode("utf-8"), date)
    secret_service = _hmac_sha256(secret_date, SERVICE)
    secret_signing = _hmac_sha256(secret_service, "tc3_request")
    signature = hmac.new(secret_signing, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()
    return (
        f"TC3-HMAC-SHA256 Credential={secret_id}/{key_scope}, "
        f"SignedHeaders={signed_headers}, Signature={signature}"
    )


def sanitize(message: object, secrets: list[str]) -> str:
    text = str(message)
    for value in secrets:
        if value:
            text = text.replace(value, "[REDACTED]")
    text = "".join(ch if ch.isprintable() and ch not in "\r\n\t" else " " for ch in text).strip()
    if len(text) > MAX_ERROR_CHARS:
        text = text[:MAX_ERROR_CHARS]
    return text


def _strip_trailing_dot(value: str) -> str:
    return value[:-1] if value.endswith(".") else value


def split_fqdn(fqdn: str, domain: str) -> str:
    """Validate that fqdn is strictly inside domain and return its SubDomain relative name."""
    if not isinstance(fqdn, str) or not isinstance(domain, str):
        raise HookError("fqdn and domain must be strings")
    raw_fqdn = fqdn.strip()
    raw_domain = domain.strip()
    if not raw_fqdn or not raw_domain or any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in raw_fqdn + raw_domain):
        raise HookError("invalid domain or record name")
    if len(raw_fqdn) > 253 or len(raw_domain) > 253:
        raise HookError("domain name too long")
    fqdn_nodot = _strip_trailing_dot(raw_fqdn)
    domain_nodot = _strip_trailing_dot(raw_domain)
    fqdn_labels = fqdn_nodot.split(".")
    domain_labels = domain_nodot.split(".")
    if any(not LABEL_RE.match(label) for label in fqdn_labels):
        raise HookError("record name contains an invalid DNS label")
    if any(not DOMAIN_LABEL_RE.match(label) for label in domain_labels):
        raise HookError("DNSPOD_DOMAIN is not a valid domain")
    fqdn_lower = fqdn_nodot.lower()
    domain_lower = domain_nodot.lower()
    if fqdn_lower == domain_lower or not fqdn_lower.endswith("." + domain_lower):
        raise HookError("record name is outside DNSPOD_DOMAIN")
    subdomain = fqdn_nodot[: len(fqdn_nodot) - len(domain_nodot) - 1]
    if not subdomain or any(not LABEL_RE.match(label) for label in subdomain.split(".")):
        raise HookError("invalid SubDomain")
    return subdomain


def normalize_txt(value: object) -> str:
    if not isinstance(value, str):
        return ""
    text = value.strip()
    if len(text) >= 2 and text[0] == '"' and text[-1] == '"':
        text = text[1:-1]
    return text


def _api_endpoint(env: dict[str, str]) -> tuple[str, str]:
    endpoint = env.get("DNSPOD_API_ENDPOINT", "").strip() or API_ENDPOINT
    parsed = urllib.parse.urlsplit(endpoint)
    if parsed.scheme not in ("http", "https") or not parsed.netloc or parsed.path not in ("", "/") or parsed.query or parsed.fragment:
        raise HookError("invalid DNSPOD_API_ENDPOINT")
    if parsed.scheme == "http":
        host = (parsed.hostname or "").lower()
        if host not in ("127.0.0.1", "localhost", "::1"):
            raise HookError("DNSPOD_API_ENDPOINT must use https outside loopback")
    return endpoint.rstrip("/") + "/", parsed.netloc


def _post(
    endpoint_url: str,
    host: str,
    secret_id: str,
    secret_key: str,
    action: str,
    payload_obj: dict[str, Any],
) -> dict[str, Any]:
    payload = json.dumps(payload_obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    timestamp = int(time.time())
    authorization = tc3_authorization(secret_id, secret_key, host, action, payload, timestamp)
    request = urllib.request.Request(
        endpoint_url,
        data=payload,
        method="POST",
        headers={
            "Authorization": authorization,
            "Content-Type": CONTENT_TYPE,
            "Host": host,
            "X-TC-Action": action,
            "X-TC-Timestamp": str(timestamp),
            "X-TC-Version": VERSION,
        },
    )
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(request, timeout=HTTP_TIMEOUT_SECONDS) as response:
            raw = response.read(4 * 1024 * 1024)
            status = response.status
    except urllib.error.HTTPError as error:
        raise ApiError(f"DNSPod HTTP {error.code}") from None
    except (urllib.error.URLError, TimeoutError, OSError):
        raise ApiError(f"DNSPod {action} request failed") from None
    if status < 200 or status >= 300:
        raise ApiError(f"DNSPod HTTP {status}")
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise ApiError("DNSPod returned invalid JSON") from None
    response = data.get("Response") if isinstance(data, dict) else None
    if not isinstance(response, dict):
        raise ApiError("DNSPod response missing Response")
    error = response.get("Error")
    if isinstance(error, dict):
        raw_code = str(error.get("Code", "Error"))
        if action == "DescribeRecordList" and raw_code == "ResourceNotFound.NoDataOfRecord":
            # Tencent Cloud returns this error code when a subdomain has no records yet.
            return {"RecordList": []}
        code = raw_code[:64]
        message = str(error.get("Message", ""))[:200]
        raise ApiError(f"DNSPod {action} error {code}: {message}")
    return response


def _record_ids(response: dict[str, Any], subdomain: str, value: str) -> list[str]:
    records = response.get("RecordList") or []
    if not isinstance(records, list):
        return []
    target_name = subdomain.strip().rstrip(".").lower()
    target_value = normalize_txt(value)
    ids: list[str] = []
    for record in records:
        if not isinstance(record, dict):
            continue
        record_type = str(record.get("Type", "")).upper()
        name = str(record.get("Name", "")).strip().rstrip(".").lower()
        if record_type != "TXT" or name != target_name:
            continue
        if normalize_txt(record.get("Value", "")) != target_value:
            continue
        record_id = record.get("RecordId")
        if isinstance(record_id, (int, str)) and str(record_id) != "":
            ids.append(str(record_id))
    return ids


def _list_records(
    endpoint_url: str,
    host: str,
    secret_id: str,
    secret_key: str,
    domain: str,
    subdomain: str,
) -> dict[str, Any]:
    return _post(
        endpoint_url,
        host,
        secret_id,
        secret_key,
        "DescribeRecordList",
        {
            "Domain": domain,
            "Subdomain": subdomain,
            "RecordType": "TXT",
            "Limit": 3000,
        },
    )


def run_hook(argv: list[str], env: dict[str, str]) -> None:
    if len(argv) != 4:
        raise HookError("usage: <hook> create|delete <fqdn> <value>")
    action, fqdn, value = argv[1], argv[2], argv[3]
    if action not in ("create", "delete"):
        raise HookError("unsupported action")
    if not VALUE_RE.match(value):
        raise HookError("invalid TXT value")
    secret_id = env.get("TENCENTCLOUD_SECRET_ID", "").strip()
    secret_key = env.get("TENCENTCLOUD_SECRET_KEY", "").strip()
    if not secret_id or not secret_key:
        raise HookError("TENCENTCLOUD_SECRET_ID and TENCENTCLOUD_SECRET_KEY are required")
    domain = env.get("DNSPOD_DOMAIN", "").strip()
    if not domain:
        raise HookError("DNSPOD_DOMAIN is required")
    subdomain = split_fqdn(fqdn, domain)
    ttl_raw = env.get("DNSPOD_TTL", "600").strip() or "600"
    try:
        ttl = int(ttl_raw)
    except ValueError:
        raise HookError("DNSPOD_TTL must be an integer") from None
    if ttl < 1 or ttl > 2147483647:
        raise HookError("DNSPOD_TTL out of range")
    record_line = env.get("DNSPOD_RECORD_LINE", "").strip() or "默认"
    endpoint_url, host = _api_endpoint(env)

    listed = _list_records(endpoint_url, host, secret_id, secret_key, domain, subdomain)
    existing = _record_ids(listed, subdomain, value)
    if action == "create":
        if existing:
            return
        try:
            _post(
                endpoint_url,
                host,
                secret_id,
                secret_key,
                "CreateRecord",
                {
                    "Domain": domain,
                    "SubDomain": subdomain,
                    "RecordType": "TXT",
                    "RecordLine": record_line,
                    "Value": value,
                    "TTL": ttl,
                },
            )
        except ApiError:
            # A concurrent create may have added the exact record; verify before failing.
            retry = _list_records(endpoint_url, host, secret_id, secret_key, domain, subdomain)
            if _record_ids(retry, subdomain, value):
                return
            raise
        return
    for record_id in existing:
        try:
            _post(
                endpoint_url,
                host,
                secret_id,
                secret_key,
                "DeleteRecord",
                {"Domain": domain, "RecordId": int(record_id) if record_id.isdigit() else record_id},
            )
        except ApiError:
            retry = _list_records(endpoint_url, host, secret_id, secret_key, domain, subdomain)
            if record_id not in _record_ids(retry, subdomain, value):
                continue
            raise


def main(argv: list[str] | None = None) -> int:
    env = {str(k): str(v) for k, v in os.environ.items()}
    try:
        run_hook(sys.argv if argv is None else argv, env)
        return 0
    except HookError as error:
        secrets = [env.get("TENCENTCLOUD_SECRET_ID", ""), env.get("TENCENTCLOUD_SECRET_KEY", "")]
        print("dnspod-dns-hook: " + sanitize(error, secrets), file=sys.stderr)
        return 1
    except Exception:
        secrets = [env.get("TENCENTCLOUD_SECRET_ID", ""), env.get("TENCENTCLOUD_SECRET_KEY", "")]
        print("dnspod-dns-hook: " + sanitize("unexpected error", secrets), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
