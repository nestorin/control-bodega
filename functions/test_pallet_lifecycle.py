import unittest
from firebase_functions import https_fn

import pallet_lifecycle


class PalletLifecycleTests(unittest.TestCase):
    def test_only_supported_status_edges_are_allowed(self):
        self.assertTrue(pallet_lifecycle._transition_allowed("RECEIVED", "IN_LABELING"))
        self.assertTrue(pallet_lifecycle._transition_allowed("STORED", "DAMAGED"))
        self.assertTrue(pallet_lifecycle._transition_allowed("IN_LABELING", "LABELED"))
        self.assertFalse(pallet_lifecycle._transition_allowed("DAMAGED", "LABELED"))
        self.assertFalse(pallet_lifecycle._transition_allowed("RECEIVED", "LABELED"))
        self.assertFalse(pallet_lifecycle._transition_allowed("LABELED", "IN_LABELING"))

    def test_transition_compares_current_status_and_rejects_assigned_or_wrong_scope(self):
        pallet = {"organizationId": pallet_lifecycle.ORG_ID, "warehouseId": "piloto-1", "status": "RECEIVED"}
        pallet_lifecycle._validate_pallet_transition(pallet, "RECEIVED", "IN_LABELING", "piloto-1")
        with self.assertRaises(https_fn.HttpsError):
            pallet_lifecycle._validate_pallet_transition(pallet, "STORED", "IN_LABELING", "piloto-1")
        with self.assertRaises(https_fn.HttpsError):
            pallet_lifecycle._validate_pallet_transition(pallet, "RECEIVED", "LABELED", "piloto-1")
        with self.assertRaises(https_fn.HttpsError):
            pallet_lifecycle._validate_pallet_transition(pallet, "RECEIVED", "IN_LABELING", "other")
        with self.assertRaises(https_fn.HttpsError):
            pallet_lifecycle._validate_pallet_transition(
                {**pallet, "shipmentId": "shipment-1"}, "RECEIVED", "IN_LABELING", "piloto-1"
            )

    def test_update_payload_never_mutates_inventory_or_lot_fields(self):
        self.assertEqual(set(pallet_lifecycle._status_update("DAMAGED")), {"status", "updatedAt"})


if __name__ == "__main__":
    unittest.main()
