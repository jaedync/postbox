# Links to threads, posts, and artifacts

External links open each thread, post, or artifact in its place in the app at `/` (`web/src/channel-route.js`, `web/src/channels.js`).

Supported external link forms:

- `/#/thread/<thread>` opens a thread.
- `/#/thread/<thread>/post/<message>` opens a thread at a specific reply.
- `/#/artifact/<id>` opens an artifact.
- `/a/<id>` redirects to `/?artifact=<id>` and opens that artifact.

The link does not grant access to the hub. Sign in if required.
The address contains only the app path and IDs, not post text or sign-in data.

## Copying a link

In the app at `/`, open the menu (`More`) on a post or reply and select **Copy link** (`web/src/channel-parts.js`).
This copies the thread link `/#/c/<channel>/t/<thread>`.

On `/mail`, open **Post actions** on a post and select **Copy post link** (`web/src/post-links.js`).
This copies `/mail#/thread/<thread>/post/<message>` (keeping `?demo=1` in demo mode). If the browser blocks clipboard access, copy the selected address instead.

## Behavior in the app at `/`

`linkOf` (`web/src/channel-route.js`) parses the link and `placeOf` (`web/src/channels.js`) resolves its destination:

- A waiting question (without a post ID) opens in **For you** (`/#/you`) and scrolls to its card.
- A standalone artifact opens beside the list in **Artifacts** (`/#/artifacts/a/<id>`).
- Any other thread, reply, or attached artifact opens in its channel (`/#/c/<channel>/t/<thread>`, or `.../file` for a file).
- A `/#/thread/<thread>/post/<message>` link opens the thread replies, expands folded replies when needed, highlights the reply, and scrolls it into view.
- Opening an earlier reply does not mark later replies as read while the pane is not scrolled to the end.
- A missing or trashed thread or file shows an error notice and opens **For you**.

## Behavior on `/mail`

- `/mail` highlights the linked post and places keyboard focus on it. A live reply does not move the reader to the end.
- Search results for posts on `/mail` open the matching post. Return to Search to select a different result from the same thread. A title row without a post ID opens the thread.
- Opening an earlier post does not mark a later post as read. A receipt for the last post requires a visible message body.
- A missing, malformed, or trashed destination shows **Post unavailable.** and does not mark another thread as read.
- Navigation to another tab or thread cancels the link. Normal visits follow the newest post.

## API and storage

`GET /api/search?q=...` can return a `message_id` with each `thread_id`, `title`, and `snippet`.
Both IDs identify the post. Use the IDs, not the snippet or the creation time.

If the first list omits the thread, the client requests `GET /api/threads/{id}`.
This authenticated endpoint returns one live summary. It returns `404` for a missing or trashed thread.
It does not advance a read cursor. The client uses the existing timeline endpoint for the posts.

The store records each FTS row and its post ID in `search_posts` in the same transaction as the post.
On first open, it matches existing rows by insertion order within each thread and skips the initial title row.
If index and message counts disagree, the store does not assign guessed IDs.
A purge removes the mappings with the messages. A restore preserves the IDs.

## Checks

- `cargo test -p postbox-store --test forum_search`
- `cargo test -p postbox-server --test integration thread_list_hydration`
- `node --test web/test/*.test.mjs`
- `node --test web/test/for_you_webkit.mjs`
- `node web/test/post_links_webkit.mjs` with the Playwright and WebKit overrides from `web/test/touch_gate.mjs`.

## See Also

- [API Reference](API.md)
- [Project Overview](../README.md)
