import { Router } from 'express';

import { createAnnotation, deleteAnnotation, listAnnotations } from '../lib/db.js';
import { requireAuth } from '../middleware/auth.js';

export const ANNOTATION_CATEGORIES = new Set(['general', 'ads', 'seo', 'security', 'infra']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_LABEL_LENGTH = 80;
const MAX_NOTES_LENGTH = 300;

function isValidIsoDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const [yearStr, monthStr, dayStr] = value.split('-');
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

/**
 * Date annotations displayed as vertical markers on dashboard sparklines.
 *
 * Guarded by requireAuth and the app-level CSRF middleware mounted on /api.
 */
export function annotationsRouter() {
  const router = Router();

  router.use(requireAuth);

  router.get('/', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ annotations: listAnnotations(null) });
  });

  router.post('/', (req, res) => {
    const body = req.body ?? {};
    const date = typeof body.date === 'string' ? body.date.trim() : '';
    const rawLabel = typeof body.label === 'string' ? body.label.trim() : '';
    const rawCategory =
      body.category === undefined || body.category === null || body.category === ''
        ? 'general'
        : String(body.category).trim();
    const rawNotes =
      body.notes === undefined || body.notes === null ? null : String(body.notes).trim();

    if (!isValidIsoDate(date)) {
      return res.status(400).json({
        error: 'invalid_date',
        message: 'Date must be a valid YYYY-MM-DD calendar date.',
      });
    }

    if (!rawLabel) {
      return res.status(400).json({
        error: 'invalid_label',
        message: 'Label is required.',
      });
    }

    if (rawLabel.length > MAX_LABEL_LENGTH) {
      return res.status(400).json({
        error: 'invalid_label',
        message: `Label must be at most ${MAX_LABEL_LENGTH} characters.`,
      });
    }

    if (!ANNOTATION_CATEGORIES.has(rawCategory)) {
      return res.status(400).json({
        error: 'invalid_category',
        message: 'Category must be one of: general, ads, seo, security, infra.',
      });
    }

    if (rawNotes !== null && rawNotes.length > MAX_NOTES_LENGTH) {
      return res.status(400).json({
        error: 'invalid_notes',
        message: `Notes must be at most ${MAX_NOTES_LENGTH} characters.`,
      });
    }

    const created = createAnnotation(null, {
      date,
      label: rawLabel,
      category: rawCategory,
      notes: rawNotes || null,
    });

    return res.status(201).json(created);
  });

  router.delete('/:id', (req, res) => {
    const rawId = req.params.id;
    if (!/^\d+$/.test(rawId)) {
      return res.status(404).json({
        error: 'annotation_not_found',
        message: 'Annotation not found.',
      });
    }

    const id = Number(rawId);
    const removed = deleteAnnotation(null, id);
    if (!removed) {
      return res.status(404).json({
        error: 'annotation_not_found',
        message: 'Annotation not found.',
      });
    }

    return res.json({ ok: true });
  });

  return router;
}
