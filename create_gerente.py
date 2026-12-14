import firebase_admin
from firebase_admin import auth, firestore

firebase_admin.initialize_app()

email = 'gerente.piloto1@exepa.com'
password = 'TempPass123!'

# 1. Crear usuario en Firebase Auth
user = auth.create_user(email=email, password=password)
uid = user.uid
print(f'Creado Auth: {uid} - {email}')

# 2. Crear documento en Firestore
db = firestore.client()
db.collection('organizations/org_exepa_001/users').document(uid).set({
    'userId': uid,
    'email': email,
    'role': 'GERENTE_ALMACEN',
    'warehouseId': 'piloto-1',
    'status': 'ACTIVE',
    'organizationId': 'org_exepa_001',
})
print(f'Creado Firestore: {uid}')
print('USUARIO GERENTE_ALMACEN CREADO EN PRODUCCIÓN')