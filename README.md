# Relay

Relay is a campus lost-and-found app. It matches reports, verifies ownership with private questions, and shows pickup instructions after all answers are correct.

## Run locally

Use Node.js 22 or later.

```powershell
npm ci
npm start
```

Open http://127.0.0.1:4173. With no Firebase configuration, Relay runs the seeded, browser-specific demo. Run `npm test` to check matching, ownership, and report validation.

## Configure Google services

1. **Firebase Authentication.** In a dedicated Firebase project, register a Web app. Enable **Authentication → Sign-in method → Google**. Under **Settings → Authorized domains**, add `127.0.0.1` for the local demo and the Cloud Run hostname when deployed. Copy the web app's project ID, API key, app ID, and auth domain into the matching settings in a local `.env` copied from `.env.example`. The Firebase Web API key is client configuration and does not authorize backend access. [Google sign-in setup](https://firebase.google.com/docs/auth/web/google-signin)
2. **Cloud Firestore.** Create a Firestore database in Native mode. In the dedicated Relay project, publish the included `firestore.rules` via the Firebase console or with `firebase deploy --only firestore:rules --project YOUR_PROJECT_ID`. The rules deny direct browser access. The server verifies Google sign-in and is the only writer to the shared campus workspace. Assign its runtime service account **Cloud Datastore User** (`roles/datastore.user`). For local testing use Application Default Credentials, for example with `gcloud auth application-default login` using a developer account with Firestore access. [Firestore IAM](https://firebase.google.com/docs/firestore/security/iam) · [Firebase Admin SDK setup](https://firebase.google.com/docs/admin/setup)
3. **Gemini.** Put a Gemini Developer API key in local `GEMINI_API_KEY`, and set `GEMINI_MODEL` to a multimodal model your account can use. The camera sends selected frames to Gemini to identify and describe the item. The finder still has to enter where it was found and any other details. When the finder continues, Gemini drafts three private ownership questions and expected answers from the photo and those notes; the finder can edit them or ask for new ones. Gemini also ranks description searches. If it is unavailable, the local matcher uses item descriptions and existing report signals. [Gemini image understanding](https://ai.google.dev/gemini-api/docs/image-understanding)
4. **Firebase Cloud Messaging (FCM).** Enable the FCM and FCM Registration APIs. In **Project settings → Cloud Messaging → Web Push certificates**, generate a key pair and use the public key as `FIREBASE_VAPID_KEY`. Set `FIREBASE_MESSAGING_SENDER_ID` if the project number cannot be derived from the app ID. Grant the runtime service account **Firebase Cloud Messaging API Admin** (`roles/firebasecloudmessaging.admin`). On HTTPS or localhost, sign in and select **Enable match alerts** under **Find my item** in a browser that supports notifications. Denying permission leaves the Match inbox available. [FCM web setup](https://firebase.google.com/docs/cloud-messaging/web/get-started) · [FCM server authentication](https://firebase.google.com/docs/cloud-messaging/send/v1-api)

Keep credentials out of Git. Cloud Run uses its attached service account for Firestore and messaging, so it does not need a downloaded service account key. Put the Gemini key in Secret Manager and give the runtime account **Secret Manager Secret Accessor** on that secret only. [Cloud Run secrets](https://cloud.google.com/run/docs/configuring/services/secrets)

## Cloud Run deployment

The Dockerfile runs the current Node server as a non-root user and supports the Cloud Run port contract. Both upload and Docker build contexts allowlist runtime files. They exclude `.env`, local report data, and service-account keys.

After selecting the correct project and setting up Cloud Run, Cloud Build, Artifact Registry, the dedicated runtime account, and the `relay-gemini-key` Secret Manager secret, deploy a private revision. Replace the example values below with values from your project.

```powershell
$relayProject = 'YOUR_PROJECT_ID'
$relayRegion = 'asia-south1'
$relayAccount = "relay-runtime@$relayProject.iam.gserviceaccount.com"
$relaySettings = "FIREBASE_PROJECT_ID=$relayProject,FIREBASE_API_KEY=YOUR_WEB_API_KEY,FIREBASE_APP_ID=YOUR_WEB_APP_ID,FIREBASE_AUTH_DOMAIN=$relayProject.firebaseapp.com,FIREBASE_VAPID_KEY=YOUR_PUBLIC_VAPID_KEY,GEMINI_MODEL=YOUR_GEMINI_MODEL"

gcloud run deploy relay --source . --project $relayProject --region $relayRegion `
  --service-account $relayAccount --allow-unauthenticated `
  --set-env-vars $relaySettings --set-secrets 'GEMINI_API_KEY=relay-gemini-key:1'
```

The public revision is reachable in a browser. Access is gated by Google sign-in and the Firestore rules, not by Cloud Run invoker authorization. Test the two-account flow locally against the configured Firebase project first. Put quotas or rate limits on paid AI endpoints before exposing access. Add the deployed hostname to Firebase Authentication's authorized domains. [Cloud Run source deployment](https://cloud.google.com/run/docs/deploying-source-code) · [Cloud Run container contract](https://cloud.google.com/run/docs/container-contract)

## Render deployment

Render runs the included Dockerfile. Render sets `PORT` itself and marks the service with `RENDER=true`, which makes Relay listen on `0.0.0.0`, trust `https://` origins, and set secure cookies.

Set these environment variables on the service:

- `FIREBASE_PROJECT_ID`, `FIREBASE_API_KEY`, `FIREBASE_APP_ID`, `FIREBASE_AUTH_DOMAIN`, `FIREBASE_VAPID_KEY`
- `GEMINI_API_KEY` (store it as a secret) and optional `GEMINI_MODEL`

For Firestore and push, add the service-account JSON as a Render secret file and set `GOOGLE_APPLICATION_CREDENTIALS` to its mount path, for example `/etc/secrets/relay-service-account.json`. Grant that account **Cloud Datastore User** and **Firebase Cloud Messaging API Admin**. Add the Render hostname to Firebase Authentication's authorized domains so Google sign-in works there.

The free instance sleeps when idle; the first request after a pause waits for it to wake.

## Verify the demo

- **Local replay.** Use **Find my item** and search for **black Sony headphones**. The demo answers are **blue moon**, **orange**, and **AK**. Verify that the pickup instructions appear after submitting all three. Search for **green umbrella** to see the empty state.
- **Shared Firebase flow.** On separate browser profiles, sign in to Relay with two Google accounts. With account A, search for a distinctive item absent from the workspace and save the unmatched report. With account B, open **Lost any item**, capture or choose a matching photo, enter where it was found, then add private questions and pickup details. With account A, verify the notification or open **Match inbox**. Answer the private questions and confirm pickup. Check that account B cannot act on account A's claim.
- **Camera.** In a supported browser, first allow camera permission. **Lost any item** should open the camera immediately. Verify that the captured item description appears before the required location and details field. Continue and confirm the three ownership questions arrive prefilled from the photo; edit one, then post. Repeat with denied permission to check the photo-picker fallback.
- **Cloud and permissions.** Confirm the runtime writes to Firestore, a signed-out browser cannot access the shared workspace, unrelated searches return no items, and push payloads contain no description, location, or answers.

The shared campus workspace is a single Firestore document in this prototype. It is suited to a small judging demo. It will need per-report and per-match documents before sustained use. Relay saves photo-derived attributes and a fingerprint. It does not keep the original image. Voice input uses browser dictation where supported and has a typing fallback.

The opening choices include adaptations of Magic UI's [Animated Grid Pattern](https://21st.dev/community/components/magicui/animated-grid-pattern) and [Shiny Button](https://21st.dev/@dillionverma/components/shiny-button).
