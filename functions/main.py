# functions/main.py - Entry point para Firebase Functions Gen2 (Python)
# Re-exporta las funciones desde el módulo ocr
# App Check enforcement: ENFORCE (reCAPTCHA Enterprise key configurada)

from ocr.main import health
from ocr.main_secure import extract_ocr_secure
from shipments import confirm_shipment, save_shipment_evidence, split_shipment_pallet, cancel_shipment, plan_shipment, approve_shipment_plan
from rbac import adjust_inventory, import_inventory, update_membership
from membership_provisioning import provision_membership_before_auth_user_created
from membership_callable import provision_membership_for_user
from receptions import (
    confirm_reception,
    create_reception,
    edit_reception,
    register_reception_pallet,
    correct_reception_pallet_quantity,
    save_evidence,
    save_reception_pallet_capture,
    validate_reception_pallet_scan,
    reception_mutation_options,
    mutate_reception,
)

# Firebase Functions Gen2 detecta automáticamente las funciones decoradas
# en este módulo principal
from labeling import (
    addBatchLine,
    createBatch,
    planLabelingBatch,
    scanSourcePallet,
    confirmHandoff,
    submitLabelingBatchToLabeling,
    registerReturn,
    createOutputPallets,
    reconcileLabelingBatch,
    closeLabelingBatch,
    cancelLabelingBatch,
    getLabelingBatchDashboard,
    getLabelingBatchDetail,
    resolveDiscrepancy,
)
from pallet_lifecycle import transition_pallet_lifecycle
