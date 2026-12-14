#!/usr/bin/env python3
"""
Generate OpenAPI spec from Firebase Functions callables.
Run: python scripts/generate_openapi.py > openapi.json
"""

import ast
import json
import re
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Set

FUNCTIONS_DIR = Path(__file__).parent.parent / "functions"

# Known parameter patterns from validation functions
PARAM_PATTERNS = {
    "create_reception": [
        "warehouseId", "supplierId", "operationId", "expectedVersion",
        "lines", "plannedPallets", "documents"
    ],
    "edit_reception": [
        "receptionId", "operationId", "expectedVersion",
        "lines", "plannedPallets", "documents"
    ],
    "register_reception_pallet": [
        "receptionId", "palletNumber", "operationId", "code", "quantity"
    ],
    "save_reception_pallet_capture": [
        "receptionId", "palletNumber", "operationId", "captures"
    ],
    "validate_reception_pallet_scan": [
        "receptionId", "code"
    ],
    "confirm_reception": [
        "receptionId", "operationId", "expectedVersion"
    ],
    "save_evidence": [
        "receptionId", "evidenceType", "storagePath", "metadata"
    ],
    "reception_mutation_options": [
        "receptionId"
    ],
    "mutate_reception": [
        "receptionId", "operationId", "action", "expectedVersion", "reason"
    ],
    "confirm_shipment": [
        "shipmentId", "operationId", "expectedVersion", "carrierEvidence"
    ],
    "save_shipment_evidence": [
        "shipmentId", "evidenceType", "storagePaths"
    ],
    "split_shipment_pallet": [
        "shipmentId", "sourceQrIdentifier", "pickedBoxes", "operationId"
    ],
    "cancel_shipment": [
        "shipmentId", "operationId"
    ],
    "adjust_inventory": [
        "warehouseId", "productId", "lotId", "delta", "reason"
    ],
    "import_inventory": [
        "warehouseId", "items"
    ],
    "update_membership": [
        "uid", "role", "warehouseIds"
    ],
    "provision_membership_before_auth_user_created": [
        "email", "role", "warehouseIds"
    ],
    "extract_ocr_secure": [
        "fileUrl", "mimeType"
    ],
    "createBatch": [
        "name", "description", "lines"
    ],
    "addBatchLine": [
        "batchId", "productId", "quantity", "unit"
    ],
    "health": []
}


def extract_callable_functions() -> List[Dict[str, Any]]:
    """Extract callable function signatures from Python files."""
    functions = []

    for py_file in FUNCTIONS_DIR.glob("*.py"):
        if py_file.name.startswith("test_") or py_file.name in ("main.py", "http_cors.py", "firestore_transactions.py", "rbac.py", "ocr.py"):
            continue

        try:
            content = py_file.read_text()
            tree = ast.parse(content)
        except SyntaxError:
            continue

        for node in ast.walk(tree):
            if isinstance(node, ast.FunctionDef):
                # Check if it's a callable (decorated with https_fn.on_call)
                is_callable = False
                for decorator in node.decorator_list:
                    if isinstance(decorator, ast.Call):
                        if hasattr(decorator.func, 'attr') and decorator.func.attr == 'on_call':
                            is_callable = True
                            break
                    elif isinstance(decorator, ast.Attribute):
                        if decorator.attr == 'on_call':
                            is_callable = True
                            break

                if is_callable:
                    # Extract docstring
                    docstring = ast.get_docstring(node) or ""

                    # Get known parameters for this function
                    known_params = PARAM_PATTERNS.get(node.name, [])

                    functions.append({
                        "name": node.name,
                        "file": py_file.name,
                        "docstring": docstring,
                        "params": known_params,
                    })

    return functions


def generate_parameter_schema(params: List[str]) -> Dict[str, Any]:
    """Generate JSON schema for function parameters."""
    properties = {}
    required = []

    for param in params:
        # Basic type inference from parameter name
        if param.endswith("Id") or param == "operationId" or param == "uid":
            properties[param] = {"type": "string", "format": "uuid"}
        elif param.endswith("Version"):
            properties[param] = {"type": "integer", "minimum": 0}
        elif param in ("quantity", "delta", "palletNumber", "lineIndex"):
            properties[param] = {"type": "integer", "minimum": 1}
        elif param in ("lines", "plannedPallets", "captures", "items", "warehouseIds", "storagePaths", "documents"):
            properties[param] = {"type": "array", "items": {"type": "object"}}
        elif param == "code":
            properties[param] = {"type": "string", "pattern": "^TQR-"}
        elif param == "action":
            properties[param] = {"type": "string", "enum": ["cancel", "restore", "hide", "show", "delete_draft"]}
        elif param == "reason":
            properties[param] = {"type": "string", "maxLength": 500}
        elif param == "mimeType":
            properties[param] = {"type": "string", "enum": ["application/pdf", "image/jpeg", "image/png"]}
        else:
            properties[param] = {"type": "string"}
        required.append(param)

    return {
        "type": "object",
        "properties": properties,
        "required": required
    }


def generate_openapi() -> Dict[str, Any]:
    """Generate OpenAPI 3.0 spec."""
    functions = extract_callable_functions()

    paths = {}
    for fn in functions:
        path = f"/{fn['name']}"
        param_schema = generate_parameter_schema(fn['params'])

        paths[path] = {
            "post": {
                "summary": fn['docstring'].split('\n')[0] if fn['docstring'] else fn['name'],
                "description": fn['docstring'],
                "operationId": fn['name'],
                "requestBody": {
                    "required": True,
                    "content": {
                        "application/json": {
                            "schema": {
                                "type": "object",
                                "properties": {
                                    "data": param_schema
                                },
                                "required": ["data"]
                            }
                        }
                    }
                },
                "responses": {
                    "200": {
                        "description": "Successful response",
                        "content": {
                            "application/json": {
                                "schema": {"type": "object"}
                            }
                        }
                    },
                    "400": {"description": "Invalid argument"},
                    "401": {"description": "Unauthenticated"},
                    "403": {"description": "Permission denied"},
                    "500": {"description": "Internal error"}
                }
            }
        }

    return {
        "openapi": "3.0.3",
        "info": {
            "title": "Control Bodega API",
            "version": "1.0.0",
            "description": "Firebase Functions callables for Control Bodega"
        },
        "servers": [
            {"url": "https://us-central1-exepa-almacen-safe.cloudfunctions.net", "description": "Production"},
            {"url": "http://localhost:5001", "description": "Local emulator"}
        ],
        "paths": paths,
        "components": {
            "securitySchemes": {
                "bearerAuth": {
                    "type": "http",
                    "scheme": "bearer",
                    "bearerFormat": "JWT"
                }
            }
        },
        "security": [{"bearerAuth": []}]
    }


if __name__ == "__main__":
    spec = generate_openapi()
    json.dump(spec, sys.stdout, indent=2)