# Stress Test Documentation

## confirm_shipment Stress Test

### Purpose

Run `confirm_shipment` callable 20 times to detect intermittent issues:

- Socket timeouts
- Race conditions
- Data inconsistencies
- Firestore transaction failures
- App Check validation failures

### Prerequisites

1. **Firebase Emulators Running**

   ```bash
   firebase emulators:start --only auth,firestore,functions,storage --project demo-exepa-dev
   ```

2. **App Check Token**
   ```bash
   # Get the token file path from the App Check lab output
   node scripts/labeling-appcheck-lab.mjs
   # Or load via HTTPS proxy
   ```

### Execution

```bash
# Basic execution (20 iterations, 0.5s delay)
APPCheck_TOKEN_FILE=/path/to/token.txt python3 scripts/stress_confirm_shipment.py

# Custom iterations
LABELING_STRESS_ITERATIONS=50 python3 scripts/stress_confirm_shipment.py

# Custom delay between iterations
LABELING_STRESS_DELAY=1.0 python3 scripts/stress_confirm_shipment.py
```

### Environment Variables

| Variable                          | Default        | Description                        |
| --------------------------------- | -------------- | ---------------------------------- |
| `LABELING_INTEGRATION_PROJECT_ID` | demo-exepa-dev | Firebase project ID                |
| `LABELING_INTEGRATION_REGION`     | us-central1    | Firebase region                    |
| `LABELING_STRESS_ITERATIONS`      | 20             | Number of test iterations          |
| `LABELING_STRESS_DELAY`           | 0.5            | Delay between iterations (seconds) |
| `APPCheck_TOKEN_FILE`             | (none)         | Path to App Check token file       |

### Expected Output

```
🧪 Starting confirm_shipment stress test
   Iterations: 20
   Delay: 0.5s
   Project: demo-exepa-dev
   Base URL: http://127.0.0.1:5001

✅ Loaded App Check token from /path/to/token

============================================================
✅ Iteration  1/20: PASSED  (200)      45ms
✅ Iteration  2/20: PASSED  (200)      38ms
...
✅ Iteration 20/20: PASSED  (200)      42ms
============================================================

📊 STRESS TEST SUMMARY
   Total:   20
   ✅ Pass:  20
   ❌ Fail:  0
   ⏭️  Skip:  0

📄 Report saved to: /tmp/stress_confirm_shipment_20261218_020000.json
```

### Exit Codes

- `0`: All iterations passed
- `1`: One or more iterations failed

### Report Format

The JSON report includes:

```json
{
  "summary": {
    "total": 20,
    "passed": 20,
    "failed": 0,
    "timestamp": "2026-12-18T02:00:00"
  },
  "iterations": [
    {
      "iteration": 1,
      "status": "passed",
      "http_status": 200,
      "elapsed_ms": 45,
      "operation_id": "confirm-xxxx"
    }
  ],
  "errors": []
}
```

## Integration Test Suite

For comprehensive integration testing with the full emulator stack:

```bash
# Run labeling integration tests
pnpm run test:integration:labeling

# Run with verbose output
LABELING_INTEGRATION_VITEST_COMMAND="pnpm vitest run --config vitest.integration.config.ts --reporter=verbose" \
  node scripts/labeling-integration-emulator.mjs
```

## Troubleshooting

### Port in Use (8080, 9100, 5001)

```bash
# Kill processes using the ports
lsof -ti:8080,9100,5001 | xargs kill -9 2>/dev/null || true
firebase emulators:start --only auth,firestore,functions,storage --project demo-exepa-dev
```

### Socket Timeout

- Check emulator logs for "could not reach" errors
- Verify Firestore emulator is accepting connections
- Reduce `LABELING_STRESS_ITERATIONS` for initial debugging

### App Check Validation Failed

- Ensure `APPCheck_TOKEN_FILE` points to a valid token
- The token must be generated for the same project as the emulator
- Check terminal output from `labeling-appcheck-lab.mjs` for token path

### Race Condition Detection

If tests fail intermittently:

1. Run with increased delay: `LABELING_STRESS_DELAY=2.0`
2. Check Firestore for duplicate operations
3. Review transaction retry logic in `functions/shipments.py`
