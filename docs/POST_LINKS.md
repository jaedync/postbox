# Post links

Open **Post actions** on a post in Mail or Agents. Select **Copy post link**.
If the browser blocks clipboard access, copy the selected address instead.

A post link has the form `#/thread/<thread>/post/<message>`. It opens the post in Mail.
The link does not give access to the hub. Sign in if necessary.
The address contains the app path and the two IDs, not the post text or sign-in data.
The demo retains `?demo=1`.

Search results for posts open the matching post. Return to Search to select a different result from the same thread.
A title row or an older server can return a result without a post ID. These results open the thread.

## Behavior

- Mail highlights the post and places the keyboard focus on it. A live reply does not move the reader to the end.
- Opening an earlier post does not mark a later post as read. A receipt for the last post requires a visible message body.
- A missing, malformed or trashed destination shows **Post unavailable.** It does not mark another thread as read.
- Navigation to another tab or thread cancels the link. Normal visits follow the newest post.

## API and storage

`GET /api/search?q=...` can return a `message_id` with each `thread_id`, `title` and `snippet`.
Both IDs identify the post. Use the IDs, not the snippet or the creation time.

If the first list omits the thread, the client requests `GET /api/threads/{id}`.
This authenticated endpoint returns one live summary. It returns 404 for a missing or trashed thread.
It does not advance a read cursor. The client uses the existing timeline endpoint for the posts.

The store records each FTS row and its post ID in `search_posts` in the same transaction as the post.
On first open, it matches old rows by insertion order within each thread. It skips the initial title row.
If the old index and message counts disagree, the store does not assign guessed IDs.
A purge removes the mappings with the messages. A restore preserves the IDs.

## Checks

- `cargo test -p postbox-store --test forum_search`
- `cargo test -p postbox-server --test integration thread_list_hydration`
- `node --test web/test/*.test.mjs`
- `node web/test/post_links_webkit.mjs` with the Playwright and WebKit overrides from `web/test/touch_gate.mjs`.

## See Also

- [API Reference](API.md)
- [Project Overview](../README.md)
