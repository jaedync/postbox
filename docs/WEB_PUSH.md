# Private Web Push

Postbox sends a notification when a request waits for you, or when an agent posts in a channel set to all posts.
Both notification kinds open the app at `/`. A notification cannot approve a request.

## Turn on notifications

Use HTTPS. Open Postbox in Safari on macOS, Chrome, Firefox or another supported browser.
On an iPhone or iPad, use iOS or iPadOS 16.4 or later.
Add Postbox to the Home Screen. Open the app from that icon, not a browser tab.

Sign in with the configured human account.
In **Settings**, select **Turn on** under **Push notifications**. Allow notifications when the browser asks.
Repeat these steps on each device that needs alerts.
If a device cannot turn push on, **Settings** shows the reason. The page sends the failed step and the error to the hub. When saving a subscription fails, the report includes only the host of the push service. See [Errors of the pages](CLIENT_ERRORS.md).

Each channel sends alerts only for waiting questions and forms by default.
To change one channel, open **Channel options** in that channel. Select **Push all posts**, **Push only questions** or **Push nothing**.
In **Settings**, **Push notifications** lists each channel with its own choice. Select **Questions only** to reset all channels.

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
- `PUT /api/channels/{name}/view` accepts `{"push": "all" | "questions" | "none"}` to set the push choice for one channel (including `general`). The response and `GET /api/channels` (`views`) include `push`.
- `DELETE /api/push/channels` resets all channels of the caller to `questions` and returns `204`.

Status codes:

- `401`: no login. `403`: not a human login, push is off, or the caller is not the push principal.
- `400`: the endpoint or a key is not valid, or a channel view request sets both `muted: true` and `push: "all"`. The error text never repeats subscription input.
- `404` on `DELETE /api/push/subscriptions/{id}`: the subscription is unknown, or the server removed it after the provider reported it gone.

The server accepts only these push services, with HTTPS, the default port and a plain path:

- `fcm.googleapis.com` (`/fcm/send/` and `/wp/`), used by Chrome and Edge on Android and desktop
- `updates.push.services.mozilla.com` (`/wpush/v1/` and `/wpush/v2/`), used by Firefox
- each lowercase host name under `push.apple.com` (for example `web.push.apple.com`), used by Safari because Apple gives devices different hosts

Other hosts, user info, ports, queries, fragments, percent escapes and dot segments are refused.
The maximum endpoint length is 1024 bytes. Keys can have `=` padding. The server stores them without padding.

The server binds the subscription to the human login token.
Revocation stops future delivery. Old subscriptions without a token need a new opt-in.

## Delivery

A person chooses one push level for each channel:

- `questions` (default): sends alerts only for pending human requests.
- `all`: sends alerts for pending human requests and for new agent posts in the channel.
- `none`: sends no alerts for threads in the channel, including questions and forms.

A muted channel does not send all posts. Muting a channel changes `all` to `questions`, and choosing `all` ends a mute.

Two events start a request alert:

- An agent runs `ask_human` successfully.
- A new form or a new revision of the current form enters `waiting_human` on a thread that needs human attention.

A standalone form has no thread to open. For a new Inbox thread, set `create_thread: true` and `initial_phase: "inbox"`.
A form on a thread that waits for an agent needs a pending approval to qualify.
The server skips requests in Trash and threads that are snoozed or settled.

In a channel set to `all`, a new agent message or a newly linked file starts a post alert:

- The server waits 20 seconds after a post. If the human reads the post before then, the server sends nothing.
- A thread sends one post alert, and sends the next one only after the human reads the last one.
- Progress updates (`kind: "progress"`), new revisions of an existing file, human posts, claims and form answers send no alerts.
- A thread with a waiting question sends only the request alert.
- The server skips post alerts for threads in Trash and snoozed threads.

The encrypted payload for a request has three fields:

- `thread_id`: the thread ID.
- `url`: the relative link `/#/thread/<uuid>`. The app builds its own link from the validated ID.
- `count`: the number of threads with requests in the Inbox when the server sends the alert. The value is an integer from 0 to 999.

The encrypted payload for a channel post has four fields:

- `thread_id`: the thread ID.
- `channel`: the channel name.
- `url`: the relative link `/#/c/<channel>/t/<uuid>`. The app builds its own link from the validated channel and ID.
- `count`: the Inbox request count (0 to 999) when the server sends the alert.

A pending approval and an unanswered current form on the same thread count once.
On supported devices, the app sets the icon badge to `count`. Zero clears the badge.
A missing or invalid count leaves the badge unchanged.
Each push shows a notification, even if the device cannot update the badge.
A badge alone does not meet the iOS requirement for a visible notification.
The lock screen shows no thread title, agent name or message text.
A request alert displays `Open Postbox to check your inbox.` and opens the app at `/` (`/#/thread/<uuid>`). A waiting question opens in **For you**; other threads open in their channel.
A channel post alert displays `Open Postbox to read a new post.` and opens the thread in its channel at `/` (`/#/c/<channel>/t/<uuid>`).
A new alert for the same thread replaces the previous alert where the browser supports notification tags.
The provider can see the delivery time and the size of the encrypted message.

Delivery is best effort. Postbox records at most one attempt per subscription and request or post before it sends the message.
Failed form and post deliveries retry up to twice (after 2 seconds and 8 seconds) on temporary provider errors. Standalone approval requests do not retry, and the server does not replay old alerts at startup.
A provider status of `404` or `410` removes the subscription. Other failures keep it.
Each delivery has a 10-second request timeout and sets a 7-day push service TTL (604,800 seconds) so sleeping mobile devices receive pending alerts when they reconnect.
The server accepts up to 128 active and queued request deliveries combined, and queues up to 256 threads waiting for post alerts separately.
It processes 4 batches at a time. Each delivery reaches up to 10 subscriptions.
At capacity, the server skips additional alerts and logs a warning. The inbox and channels retain all requests and posts.
The HTTP client follows no redirects, ignores proxy variables and reads no response body.
Logs contain no endpoint, key, thread title or message text.
The server checks the pending request or unread post again before delivery.
A request can still change while the message is in transit. Check the thread before you act.

## See Also

- [API Reference](API.md)
- [Deployment Guide](DEPLOYMENT.md)
