# GitHub Secrets Required for CI/CD

Configura estos secrets en **Settings → Secrets and variables → Actions** del repositorio `nestorin/control-bodega`.

---

## 🔥 Firebase (Obligatorios)

| Secret                     | Descripción                                                                                                                                                       | Cómo obtener                                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `FIREBASE_SERVICE_ACCOUNT` | Service Account JSON con permisos: Firebase Hosting Admin, Cloud Functions Admin, Cloud Firestore Admin, Cloud Storage Admin                                      | Firebase Console → Project Settings → Service Accounts → Generate new private key |
| `FIREBASE_TOKEN`           | (Opcional) Token de Firebase CLI para `firebase deploy` directo. **No necesario** si usas `FIREBASE_SERVICE_ACCOUNT` con `FirebaseExtended/action-hosting-deploy` | `firebase login:ci` en local                                                      |
| `FIREBASE_PROJECT_ID`      | ID del proyecto Firebase                                                                                                                                          | `exepa-almacen-safe` (ya está en workflow como env var)                           |

---

## 🌐 Firebase Web Config (Obligatorios para build)

| Secret                              | Descripción                                                    |
| ----------------------------------- | -------------------------------------------------------------- |
| `VITE_FIREBASE_API_KEY`             | Web API Key (Project Settings → General → Your apps → Web app) |
| `VITE_FIREBASE_AUTH_DOMAIN`         | Auth domain (ej: `exepa-almacen-safe.firebaseapp.com`)         |
| `VITE_FIREBASE_PROJECT_ID`          | Project ID (ej: `exepa-almacen-safe`)                          |
| `VITE_FIREBASE_STORAGE_BUCKET`      | Storage bucket (ej: `exepa-almacen-safe.firebasestorage.app`)  |
| `VITE_FIREBASE_MESSAGING_SENDER_ID` | Messaging sender ID                                            |
| `VITE_FIREBASE_APP_ID`              | App ID (ej: `1:123456789:web:abcdef...`)                       |
| `VITE_RECAPTCHA_SITE_KEY`           | reCAPTCHA Enterprise site key (App Check)                      |

---

## 📊 Observabilidad (Opcionales pero recomendados)

| Secret            | Descripción                             |
| ----------------- | --------------------------------------- |
| `VITE_SENTRY_DSN` | Sentry DSN para frontend error tracking |
| `CODECOV_TOKEN`   | Codecov token para coverage reports     |

---

## 🧪 Testing (Opcional)

| Secret             | Descripción                                                                                                                                                                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SMOKE_TEST_TOKEN` | Firebase ID token válido para smoke test post-deploy de callables protegidos. Generar con: `firebase auth:export --project exepa-almacen-safe --format=json` y extraer un `idToken` de usuario de prueba, o crear un custom token via Admin SDK. |

---

## ✅ Checklist de configuración

- [ ] `FIREBASE_SERVICE_ACCOUNT` (JSON completo, una sola línea en el secret)
- [ ] 7 secrets de `VITE_FIREBASE_*`
- [ ] `VITE_RECAPTCHA_SITE_KEY`
- [ ] `VITE_SENTRY_DSN` (si usas Sentry)
- [ ] `CODECOV_TOKEN` (si usas Codecov)
- [ ] `SMOKE_TEST_TOKEN` (para smoke test real de callables)

---

## 🔒 Permisos mínimos del Service Account

El service account en `FIREBASE_SERVICE_ACCOUNT` necesita estos roles IAM:

```
roles/firebasehosting.admin
roles/cloudfunctions.admin
roles/datastore.owner (Firestore)
roles/storage.admin
roles/firebase.rules.admin
```

Se pueden crear roles personalizados más restrictivos si se desea.

---

## 🚀 Primer deploy manual (para validar secrets)

```bash
# En local, con secrets exportados como variables de entorno
firebase deploy --project exepa-almacen-safe --token "$FIREBASE_TOKEN"
```

Si funciona en local, el CI/CD funcionará en GitHub Actions.
