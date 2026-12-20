# Private Web Push

Postbox sends a notification when an agent asks a human for a decision.
The notification opens the thread. It cannot approve a request.

## Configure the server

Use one human principal per hub for push notifications.
Postbox has one shared inbox. It does not assign a request to a specific human.
Do not enable push on a hub with separate private inboxes.

Generate one P-256 VAPID key pair with a trusted tool.
Set these variables only in the server environment:

| Variable | Value |
| --- | --- |
| `POSTBOX_PUSH_PRINCIPAL` | The human principal ID that receives requests. Password login uses `owner`. |
| `POSTBOX_VAPID_PUBLIC_KEY` | The 65-byte uncompressed public point in base64url without padding. |
| `POSTBOX_VAPID_PRIVATE_KEY` | The 32-byte private scalar in base64url without padding. |
| `POSTBOX_VAPID_SUBJECT` | A `mailto:` or `https://` contact URI for the operator. The push provider can see this URI. |

Use an HTTPS contact page to keep your email address private.
Include a host, but no user information, in the HTTPS URL.
Use at most 256 ASCII bytes for the subject. Do not include spaces or control characters.

Keep the private key out of logs, command lines and source control.
Protect the SQLite database and backups. They contain private subscription endpoints and authentication keys.
Restart the server after a configuration change.
A missing or invalid setting disables push. A public key alone does not enable it.
After a key change, unsubscribe each browser and subscribe again.

## Browser API

Use human authentication. Cookie requests also require the normal CSRF checks.

- `GET /api/push/vapid-public-key` returns `{ "enabled": false, "public_key": null }` unless the caller can subscribe.
- `POST /api/push/subscriptions` accepts `endpoint`, `p256dh`, `auth_key` and an optional `user_agent`. Use base64url without padding for both keys. The server returns `201` and the subscription `id` only.
- `DELETE /api/push/subscriptions/{id}` removes the subscription. Remove the browser subscription too.

Status codes:

- `401`: no login. `403`: not a human login, push is off, or the caller is not the push principal.
- `400`: the endpoint or a key is not valid. The error text never repeats the input.
- `404` on `DELETE`: the subscription is unknown, or the server removed it after the provider reported it gone.

The server accepts only these push services, with HTTPS, the default port and a plain path:

- `fcm.googleapis.com` (`/fcm/send/` and `/wp/`), used by Chrome and Edge on Android and desktop
- `updates.push.services.mozilla.com` (`/wpush/v1/` and `/wpush/v2/`), used by Firefox
- `web.push.apple.com`, used by Safari

Other hosts, user info, ports, queries, fragments, percent escapes and dot segments are refused.
The maximum endpoint length is 1024 bytes. Keys can have `=` padding. The server stores them without padding.

The server binds the subscription to the human login token.
Revocation stops future delivery. Old subscriptions without a token need a new opt-in.

## Delivery

Only a successful `ask_human` command starts delivery.
Messages, claims, artifact edits and other activity do not start delivery.
The encrypted payload contains `thread_id` and `url` (`/#thread/<uuid>`).
Do not show thread data on the lock screen.
The provider can see the delivery time and the size of the encrypted message.

Delivery is best effort. Postbox records at most one attempt per subscription and request before it sends the message.
It does not retry a failed attempt or replay old requests at startup.
A provider status of `404` or `410` removes the subscription. Other failures keep it.
Each delivery has a 10-second limit. The server accepts up to 128 active and queued requests combined.
It processes 4 requests at a time. Each request reaches up to 10 subscriptions.
At capacity, the server skips additional alerts and logs a warning. The inbox retains the requests.
The HTTP client follows no redirects, ignores proxy variables and reads no response body.
Logs contain no endpoint, key, thread title or message text.
The server checks the pending request again before delivery.
A request can still change while the message is in transit. Check the thread before you act.
