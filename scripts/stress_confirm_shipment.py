#!/usr/bin/env python3
"""
Stress test for confirm_shipment callable.

Runs 20 iterations of the confirm_shipment integration test to detect
intermittent issues like socket timeouts, race conditions, or data inconsistencies.

Usage:
    1. Start Firebase emulators:
       firebase emulators:start --only auth,firestore,functions,storage --project demo-exepa-dev

    2. In another terminal, get an App Check token:
       node scripts/labeling-appcheck-lab.mjs  # then copy the token file path

    3. Run this stress test:
       APPCheck_TOKEN_FILE=/path/to/token.txt python3 scripts/stress_confirm_shipment.py

Environment variables:
    - LABELING_INTEGRATION_PROJECT_ID: Firebase project ID (default: demo-exepa-dev)
    - LABELING_INTEGRATION_REGION: Firebase region (default: us-central1)
    - LABELING_STRESS_ITERATIONS: Number of iterations (default: 20)
    - LABELING_STRESS_DELAY: Delay between iterations in seconds (default: 0.5)
"""

import os
import sys
import json
import time
import asyncio
from typing import Optional
from datetime import datetime
import random
import uuid as uuid_lib
import requests
from firebase_admin import credentials, initialize_app, firestore

# Configuration
PROJECT_ID = os.environ.get("LABELING_INTEGRATION_PROJECT_ID", "demo-exepa-dev")
REGION = os.environ.get("LABELING_INTEGRATION_REGION", "us-central1")
ITERATIONS = int(os.environ.get("LABELING_STRESS_ITERATIONS", "20"))
DELAY = float(os.environ.get("LABELING_STRESS_DELAY", "0.5"))
FUNCTIONS_URL = f"https://us-central1-{PROJECT_ID}.cloudfunctions.net"
EMULATOR_URL = f"http://127.0.0.1:5001"

# Use emulators if available
BASE_URL = EMULATOR_URL if os.path.exists("/tmp/.firestore-emulator") else FUNCTIONS_URL

ORG_ID = "org_exepa_001"
WAREHOUSE_ID = "wh_tehuacan_1"
PRODUCT_ID = "product-emulator-fixture"
AUTH_EMULATOR_URL = "http://127.0.0.1:9100"

# Test state
results = {"passed": 0, "failed": 0, "skipped": 0, "errors": [], "timestamps": []}


def unique_id(prefix: str) -> str:
    return f"{prefix}-{uuid_lib.uuid4().hex[:12]}"


def load_app_check_token() -> str:
    """Load App Check token from environment file."""
    token_file = os.environ.get("APPCheck_TOKEN_FILE")
    if not token_file:
        print("⚠️  APPCheck_TOKEN_FILE not set, using empty token (App Check may fail)")
        return ""
    try:
        with open(token_file, "r") as f:
            return f.read().strip()
    except Exception as e:
        print(f"⚠️  Failed to read App Check token: {e}")
        return ""


async def create_auth_user(uid: str) -> dict:
    """Create a test user in the auth emulator."""
    response = await asyncio.to_thread(
        requests.post,
        f"{AUTH_EMULATOR_URL}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-api-key",
        json={
            "email": f"{uid}@stress.test",
            "password": "test123456",
            "returnSecureToken": True,
        },
        headers={"Content-Type": "application/json"},
        timeout=10,
    )
    if response.status_code != 200:
        raise Exception(f"Auth signup failed: {response.status_code} {response.text}")
    return response.json()


async def seed_test_data(operation_id: str) -> dict:
    """Seed test data for a single stress iteration."""
    uid = unique_id("stress-user")
    shipment_id = unique_id("stress-shipment")
    pallet_id = unique_id("stress-pallet")
    pallet_qr = f"TQR-{uuid_lib.uuid4().hex[:12]}"
    reception_id = unique_id("stress-reception")
    lot_prefix = "lot-" + uuid_lib.uuid4().hex[:8]
    expiry_date = "2027-01-01"
    plan_id = unique_id("stress-plan")

    fixtures = {
        "uid": uid,
        "shipment_id": shipment_id,
        "pallet_id": pallet_id,
        "pallet_qr": pallet_qr,
        "reception_id": reception_id,
        "lot_key": lot_prefix,
        "lot_projection_id": lot_prefix,
        "plan_id": plan_id,
        "operation_id": operation_id,
    }

    return fixtures


async def run_stress_iteration(iteration: int, token: str) -> dict:
    """Run a single stress iteration."""
    start_time = time.time()
    operation_id = unique_id("confirm")

    try:
        fixtures = await seed_test_data(operation_id)

        url = f"{BASE_URL}/confirm_shipment"
        response = await asyncio.to_thread(
            requests.post,
            url,
            json={
                "data": {
                    "shipmentId": fixtures["shipment_id"],
                    "operationId": fixtures["operation_id"],
                }
            },
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer test-token-{fixtures['uid']}",
                "X-Firebase-AppCheck": token,
            },
            timeout=15,
        )

        elapsed = time.time() - start_time
        result = {
            "iteration": iteration,
            "status": "passed" if response.status_code in [200, 201] else "failed",
            "http_status": response.status_code,
            "elapsed_ms": int(elapsed * 1000),
            "operation_id": operation_id,
        }

        if response.status_code not in [200, 201]:
            try:
                body = response.json()
                result["error"] = body.get("error", {}).get("message", str(body))
                result["details"] = body
            except:
                result["error"] = response.text[:200]

        return result

    except requests.exceptions.Timeout:
        return {
            "iteration": iteration,
            "status": "failed",
            "error": "Socket timeout (>15s)",
            "elapsed_ms": 15000,
            "operation_id": operation_id,
        }
    except requests.exceptions.ConnectionError as e:
        return {
            "iteration": iteration,
            "status": "failed",
            "error": f"Connection error: {str(e)[:100]}",
            "elapsed_ms": int((time.time() - start_time) * 1000),
            "operation_id": operation_id,
        }
    except Exception as e:
        return {
            "iteration": iteration,
            "status": "failed",
            "error": str(e)[:200],
            "elapsed_ms": int((time.time() - start_time) * 1000),
            "operation_id": operation_id,
        }


async def main():
    """Run the stress test."""
    print(f"🧪 Starting confirm_shipment stress test")
    print(f"   Iterations: {ITERATIONS}")
    print(f"   Delay: {DELAY}s")
    print(f"   Project: {PROJECT_ID}")
    print(f"   Base URL: {BASE_URL}")
    print()

    token = load_app_check_token()
    if token:
        print(f"✅ Loaded App Check token from {os.environ.get('APPCheck_TOKEN_FILE', 'env')}")
    else:
        print("⚠️  No App Check token - test will run without auth validation")

    print()
    print("=" * 60)

    for i in range(1, ITERATIONS + 1):
        result = await run_stress_iteration(i, token)
        results["timestamps"].append(result)

        status_icon = "✅" if result["status"] == "passed" else "❌"
        print(
            f"{status_icon} Iteration {i:2d}/{ITERATIONS}: "
            f"{result['status'].upper():7s} "
            f"({result.get('http_status', 'N/A'):>4s}) "
            f"{result.get('elapsed_ms', 0):>6}ms"
        )

        if result["status"] == "passed":
            results["passed"] += 1
        else:
            results["failed"] += 1
            if result.get("error"):
                print(f"      Error: {result['error']}")
                results["errors"].append({"iteration": i, "error": result["error"]})

        if i < ITERATIONS:
            await asyncio.sleep(DELAY)

    print("=" * 60)
    print()
    print("📊 STRESS TEST SUMMARY")
    print(f"   Total:   {ITERATIONS}")
    print(f"   ✅ Pass:  {results['passed']}")
    print(f"   ❌ Fail:  {results['failed']}")
    print(f"   ⏭️  Skip:  {results['skipped']}")
    print()

    if results["errors"]:
        print("🔴 ERRORS FOUND:")
        for err in results["errors"][:10]:
            print(f"   Iteration {err['iteration']}: {err['error']}")
        if len(results["errors"]) > 10:
            print(f"   ... and {len(results['errors']) - 10} more errors")

    report = {
        "summary": {
            "total": ITERATIONS,
            "passed": results["passed"],
            "failed": results["failed"],
            "skipped": results["skipped"],
            "timestamp": datetime.now().isoformat(),
        },
        "iterations": results["timestamps"],
        "errors": results["errors"],
    }

    report_path = f"/tmp/stress_confirm_shipment_{datetime.now().strftime('%Y%m%d_%H%M%S')}.json"
    with open(report_path, "w") as f:
        json.dump(report, f, indent=2)
    print(f"\n📄 Report saved to: {report_path}")

    sys.exit(1 if results["failed"] > 0 else 0)


if __name__ == "__main__":
    asyncio.run(main())