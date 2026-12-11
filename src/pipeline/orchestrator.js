import { transcribeTracks } from './transcribe.js';
import { buildTranscript, computeTalkTime } from './summarize.js';
import { getSummarizer } from '../adapters/summarizer/index.js';
import { describeSummarizerError } from '../adapters/summarizer/errors.js';
import { resolveSummaryLanguage } from '../adapters/summarizer/languages.js';
import { setMeetingProgress, clearMeetingProgress } from './progress.js';
import { registerJob, getJob, removeJob } from './jobs.js';

export async function processMeeting(db, meetingId, opts) {
  // Register this pipeline as a cancellable job. The dashboard's cancel /
  // delete / clear-generated endpoints call cancelJob(meetingId) which aborts
  // this controller — the signal is threaded into transcribeTracks so an
  // in-flight pipeline stops promptly instead of hammering a dead STT
  // endpoint forever.
  const job = registerJob(meetingId, { phase: 'transcribing' });
  try {
    return await processMeetingInner(db, meetingId, opts, job.controller.signal);
  } finally {
    // Only drop the registry entry if it's still ours — a concurrent pipeline
    // for the same meeting (retry racing a stuck run) may have registered its
    // own controller after this one finished.
    if (getJob(meetingId) === job) removeJob(meetingId);
  }
}

async function processMeetingInner(db, meetingId, opts, signal) {
  const meeting = db.getMeeting(meetingId);
  const totalTracks = Array.isArray(opts.tracks) ? opts.tracks.length : 1;

  setMeetingProgress(meetingId, {
    phase: 'transcribing',
    completed: 0,
    total: totalTracks,
    percent: 0,
    startedAt: Date.now(),
  });

  const onProgress = (p) => {
    setMeetingProgress(meetingId, {
      phase: 'transcribing',
      ...p,
    });
  };

  const transcribe = opts.transcribe || ((tracks, cfg) => transcribeTracks(tracks, cfg, {
    db,
    onProgress,
    signal,
    ...(opts.transcribeDeps || {}),
  }));
  const isSummarizerEnabled = opts.cfg?.summarizerEnabled !== false;
  const summarizer = isSummarizerEnabled ? (opts.summarizer || getSummarizer(opts.cfg, db)) : null;

  db.setMeetingStatus(meetingId, 'processing');

  let utterances;
  let failures = [];
  const transcribeStart = Date.now();
  try {
    const result = await transcribe(opts.tracks, opts.cfg);
    // transcribeTracks returns { utterances, failures }, but opts.transcribe
    // is an injectable seam other callers/tests still use to return a bare
    // utterances array — accept both shapes.
    if (Array.isArray(result)) {
      utterances = result;
    } else {
      utterances = result.utterances;
      failures = result.failures || [];
    }
  } catch (err) {
    clearMeetingProgress(meetingId);
    db.setTranscriptionComplete(meetingId, false);
    db.setMeetingStatus(meetingId, 'transcription_failed');
    err.userMessage = `Transcription failed — the STT sidecar may be down or unreachable. (${err.message})`;
    throw err;
  }
  const transcribeMs = Date.now() - transcribeStart;

  // If the pipeline was cancelled mid-transcription (user hit cancel / deleted
  // the meeting), stop here — don't save partial results or run the summarizer.
  if (signal.aborted) {
    clearMeetingProgress(meetingId);
    db.setTranscriptionComplete(meetingId, false);
    db.setMeetingStatus(meetingId, 'transcription_failed');
    const err = new Error('Transcription cancelled by user');
    err.userMessage = 'Transcription was cancelled.';
    throw err;
  }

  // A2: one or more tracks failing STT must not sink a meeting that
  // otherwise has usable transcript — only bail out when every track
  // failed and nothing came through.
  if (failures.length > 0) {
    console.warn(`[orchestrator] ${failures.length} track(s) failed transcription for meeting ${meetingId}:`);
    for (const f of failures.slice(0, 5)) {
      console.warn(`  - Track (${f.displayName || f.userId}): ${f.error}`);
    }
    if (failures.length > 5) {
      console.warn(`  ... and ${failures.length - 5} more failure(s)`);
    }
  }
  if (utterances.length === 0 && failures.length > 0) {
    db.setTranscriptionComplete(meetingId, false);
    db.setMeetingStatus(meetingId, 'transcription_failed');
    const firstErr = failures[0]?.error || 'Unknown STT failure';
    const err = new Error(`All ${failures.length} track(s) failed transcription: ${firstErr}`);
    err.userMessage = `Transcription failed: ${firstErr}`;
    throw err;
  }
  try {
    db.replaceUtterances(meetingId, utterances, { complete: failures.length === 0 });
  } catch (err) {
    db.setMeetingStatus(meetingId, 'transcription_failed');
    err.userMessage = `Transcription could not be saved safely. (${err.message})`;
    throw err;
  }

  // Nobody actually spoke (bot joined an empty/near-silent channel). Don't
  // summarize or deliver — signal the caller to discard the meeting so these
  // empties never clutter the archive.
  if (utterances.length === 0) {
    db.setMeetingStatus(meetingId, 'empty');
    return { notes: null, talktime: [], empty: true };
  }

  // Apply custom display name overrides per guild before rendering
  const effectiveUtterances = utterances.map(u => ({
    ...u,
    displayName: db.getEffectiveDisplayName(meeting.guild_id, u.userId, u.displayName),
  }));
  const transcript = buildTranscript(effectiveUtterances);
  const talktime = computeTalkTime(effectiveUtterances);
  const attendees = db.listAttendees(meetingId).map((a) => a.display_name);
  const meta = {
    channelName: meeting.channel_name,
    date: meeting.started_at,
    attendees,
    summaryLanguage: resolveSummaryLanguage(opts.cfg),
    summaryPrompt: opts.cfg.summaryPrompt,
  };

  let notes = null;
  let summarizeMs = 0;
  let modelUsed = 'disabled';

  if (isSummarizerEnabled && summarizer) {
    setMeetingProgress(meetingId, {
      phase: 'summarizing',
      completed: totalTracks,
      total: totalTracks,
      percent: 92,
      etaSeconds: 15,
    });
    const summarizeStart = Date.now();
    try {
      notes = await summarizer.summarize(transcript, meta);
    } catch (err) {
      clearMeetingProgress(meetingId);
      db.setMeetingStatus(meetingId, 'summary_failed');
      // FallbackSummarizer already composed a message naming both attempts; don't
      // overwrite it with one that only mentions the primary provider.
      err.userMessage ??= describeSummarizerError(err, opts.cfg.summarizerProvider);
      throw err;
    }
    summarizeMs = Date.now() - summarizeStart;
    modelUsed = summarizer.lastUsed ?? `${opts.cfg.summarizerProvider}:${opts.cfg.summarizerModel || ''}`;
  } else {
    console.log(`[pipeline] meeting ${meetingId}: summarization disabled, skipping LLM summary`);
  }

  const timings = { transcribeMs, summarizeMs, tracks: opts.tracks.length };
  console.log(`[pipeline] meeting ${meetingId}: transcribe ${transcribeMs}ms (${opts.tracks.length} tracks), summarize ${summarizeMs}ms`);

  db.saveSummary(meetingId, notes, talktime, modelUsed, new Date().toISOString(), timings);
  if (notes) {
    // Seed createdAt from the MEETING date, not now(): a pipeline that runs long
    // (long transcription queue) would otherwise stamp today onto a meeting that
    // started hours ago, so the action items collapse onto the wrong day in the
    // timeline view. (Mirrors what db.backfillTodos + realignTodoDates already do
    // for backfilled rows.)
    db.seedTodos(meetingId, meeting.guild_id, notes.actionItems || [], meeting.started_at);
  }
  db.setMeetingStatus(meetingId, 'done', new Date().toISOString());
  clearMeetingProgress(meetingId);

  // Delivery is the last step and runs AFTER the summary is safely persisted, so
  // a posting failure (missing perms, deleted channel) must not throw away a
  // finished meeting or flip it back to a failed state — the notes already live
  // in the dashboard. Surface it via `delivered` + `deliveryError` so callers can
  // log it or offer a re-post, without treating the meeting as failed.
  let delivered = false;
  let deliveryError = null;
  if (opts.deliver && notes) {
    try {
      await opts.deliver(notes, talktime, meta);
      delivered = true;
    } catch (err) {
      deliveryError = err.message || String(err);
      console.error(`[pipeline] meeting ${meetingId} summarized but delivery failed: ${deliveryError}`);
    }
  }
  return { notes, talktime, delivered, deliveryError };
}
