// The file of a post beside its conversation: a form, a document, a page, a picture, a diff. The renderers are the
// ones of Mail, so nothing about a file or a form is new here.

import { authorOf, ago } from './channel-model.js';
import { ART, button, kindOf, reconcile, wholeForm } from './channel-parts.js';
import { renderCardArtifact, renderDashboardArtifact, renderDiffArtifact, renderGalleryArtifact, renderMarkdownArtifact, renderMotionArtifact } from './renderers.js';
import { createStage, isStageArtifact } from './stage.js';
import { el, icon } from './viewers.js';

export function createFilePane(ctx, api) {
  let stage = null; // { id, stage }

  const save = (run, artifact) => async (...args) => {
    try {
      await run(...args);
    } catch (error) {
      console.warn('The review was not saved:', error?.status ?? error?.name);
    }
    ctx.store.reloadFile(artifact.id);
  };

  function content(thread, artifact) {
    if (isStageArtifact(artifact)) {
      stage = { id: artifact.id, stage: createStage(artifact, { fresh: async (rev) => (await ctx.store.loadFile(artifact.id, rev))?.view }) };
      return el('div', 'file-stage', stage.stage.node);
    }
    switch (artifact.kind) {
      case 'form': return wholeForm(ctx, thread, artifact);
      case 'markdown': return renderMarkdownArtifact(artifact, { onAddComment: save((anchor, body) => api.addArtifactComment(artifact.id, 'block', anchor, body), artifact), shownTitle: artifact.title });
      case 'diff': return renderDiffArtifact(artifact, { onHunkDecision: save((hunk, action) => api.reviewHunk(artifact.id, hunk, action, artifact.artifact_rev), artifact) });
      case 'gallery': return renderGalleryArtifact(artifact, { onGalleryUpdate: () => {}, onGalleryDecide: save((item, action) => api.decideGalleryItem(artifact.id, item, action, artifact.artifact_rev), artifact) });
      case 'dashboard': return renderDashboardArtifact(artifact);
      case 'card': return renderCardArtifact(artifact);
      case 'motion': return renderMotionArtifact(artifact);
      default: return el('p', 'pane-note', 'Open this file in Mail.');
    }
  }

  function close() {
    stage?.stage.dispose();
    stage = null;
  }

  return {
    close,
    /** A page, a picture or a model has its own full screen. A document or a form takes the whole window. */
    full() {
      if (stage) stage.stage.enter();
      else ctx.ui.full = !ctx.ui.full;
      ctx.redraw();
    },
    draw(host, thread) {
      const { value: artifact, error } = ctx.store.file(thread);
      if (!artifact) {
        if (error) reconcile(host, [{ key: 'error', sig: '' }], () => el('div', 'pane-note', el('p', null, 'The file did not load.'), button('btn btn-secondary', 'Try again', () => ctx.store.reloadFile(thread.artifact_id))));
        return;
      }
      const { label } = kindOf(thread);
      const facts = [label, authorOf(thread).handle, ago(ctx.now() - (thread.updated_at ?? 0)), artifact.artifact_rev > 1 ? 'version ' + artifact.artifact_rev : null].filter(Boolean).join(' · ');
      const sig = [artifact.artifact_rev, artifact.server_rev, artifact.editing === true, artifact.submittedAt ?? 0, thread.delivery?.stage, Boolean(artifact.conflict), JSON.stringify(artifact.decisions ?? null)].join(':');
      const staged = isStageArtifact(artifact);
      reconcile(host, [{ key: 'title', sig: facts + artifact.title }, { key: 'file-' + artifact.id, sig: staged ? String(artifact.artifact_rev) : sig }], (row) => {
        if (row.key === 'title') {
          const mail = el('a', 'mail-link', icon(...ART.link), 'Open in Mail');
          mail.href = '/#/thread/' + encodeURIComponent(thread.id);
          return el('header', 'file-head' + (staged ? ' is-stage' : ''), el('h2', null, artifact.title || thread.title), el('p', 'file-facts', facts, ' · ', mail));
        }
        close();
        return el('div', 'file-body is-' + artifact.kind, content(thread, artifact));
      });
    },
  };
}
