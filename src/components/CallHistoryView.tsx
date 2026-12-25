import React, { useEffect, useState } from 'react';
import {
  PhoneCall,
  Search,
  Download,
  Mic,
  Voicemail,
  UserCheck,
  Volume2,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { CallSession } from '../types/telephony';
import { CompactAudioPlayer, formatAudioBytes } from './CompactAudioPlayer';

interface CallHistoryViewProps {
  calls: CallSession[];
  onSelectCall: (call: CallSession) => void;
  onRefresh?: () => Promise<void> | void;
  onDeleteRecording?: (
    callId: string
  ) => Promise<{ success: boolean; freedBytes?: number; error?: string }>;
}

export const CallHistoryView: React.FC<CallHistoryViewProps> = ({
  calls,
  onSelectCall,
  onRefresh,
  onDeleteRecording,
}) => {
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<
    'all' | 'completed' | 'voicemail' | 'recorded' | 'in-progress' | 'failed'
  >('all');
  const [inspectSession, setInspectSession] = useState<CallSession | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteNotice, setDeleteNotice] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  const totalRecordingBytes = calls.reduce(
    (sum, c) => sum + (c.recordingUrl ? c.recordingSizeBytes || 0 : 0),
    0
  );

  const handleConfirmDeleteRecording = async (callId: string) => {
    if (!onDeleteRecording) return;
    setDeletingId(callId);
    setDeleteNotice(null);
    try {
      const result = await onDeleteRecording(callId);
      if (result.success) {
        setConfirmDeleteId(null);
        const freedLabel = formatAudioBytes(result.freedBytes);
        setDeleteNotice({
          type: 'success',
          text: freedLabel
            ? `Recording deleted · freed ${freedLabel} on server. Call record & transcript kept.`
            : 'Recording deleted from server. Call record & transcript kept.',
        });
        await onRefresh?.();
        setTimeout(() => setDeleteNotice(null), 5000);
      } else {
        setDeleteNotice({
          type: 'error',
          text: result.error || 'Could not delete recording.',
        });
      }
    } finally {
      setDeletingId(null);
    }
  };

  const handleRefresh = async () => {
    if (!onRefresh) return;
    setIsRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setTimeout(() => setIsRefreshing(false), 400);
    }
  };

  // Auto-poll every 1s if any call is actively recording or finalizing right after hangup
  const hasPendingRecording = calls.some(
    (c) => c.recordingStatus === 'recording' && !c.recordingUrl
  );

  useEffect(() => {
    if (!hasPendingRecording || !onRefresh) return;
    const interval = setInterval(() => {
      void onRefresh();
    }, 1000);
    return () => clearInterval(interval);
  }, [hasPendingRecording, onRefresh]);

  // Keep inspectSession synced when calls list updates with newly finalized recordingUrl
  useEffect(() => {
    if (!inspectSession) return;
    const updated = calls.find((c) => c.id === inspectSession.id);
    if (updated && updated !== inspectSession) {
      setInspectSession(updated);
    }
  }, [calls, inspectSession]);

  const filteredCalls = calls.filter((call) => {
    const q = searchTerm.toLowerCase();
    const matchesSearch =
      call.to.toLowerCase().includes(q) ||
      call.script.toLowerCase().includes(q) ||
      (call.capturedDigits && call.capturedDigits.includes(searchTerm)) ||
      (call.capturedSpeech && call.capturedSpeech.toLowerCase().includes(q));

    if (!matchesSearch) return false;

    if (statusFilter === 'all') return true;
    if (statusFilter === 'completed') return call.status === 'completed';
    if (statusFilter === 'voicemail') return call.answeredBy === 'voicemail';
    if (statusFilter === 'recorded') return Boolean(call.recordingUrl);
    if (statusFilter === 'in-progress')
      return [
        'queued',
        'initiating',
        'ringing',
        'in-progress',
        'collecting-input',
        'awaiting-operator',
      ].includes(call.status);
    if (statusFilter === 'failed')
      return ['failed', 'busy', 'no-answer'].includes(call.status);
    return true;
  });

  const exportJson = () => {
    const blob = new Blob([JSON.stringify(calls, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `voicedrop-telemetry-logs-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-5 max-w-6xl mx-auto">
      {/* Top Banner & Stats */}
      <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 lg:p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-bold text-white tracking-tight mb-1">
              Call History, Voice Recordings &amp; Voicemail Detection
            </h2>
            <p className="text-xs text-slate-400">
              Play recorded call audio anytime, review spoken caller transcripts, inspect keypad entries, and review human vs. voicemail answers.
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {onRefresh && (
              <button
                type="button"
                onClick={handleRefresh}
                className="flex items-center gap-1.5 px-3 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin text-indigo-400' : ''}`} />
                <span>Refresh</span>
              </button>
            )}
            <button
              type="button"
              onClick={exportJson}
              disabled={calls.length === 0}
              className="flex items-center gap-1.5 px-3 py-2 bg-slate-950 hover:bg-slate-800 text-slate-300 hover:text-white border border-slate-800 rounded-lg text-xs font-semibold transition-colors disabled:opacity-50 whitespace-nowrap cursor-pointer"
            >
              <Download className="w-3.5 h-3.5 text-indigo-400" />
              <span>Export JSON</span>
            </button>
          </div>
        </div>

        {/* Quick Stats Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-5 pt-4 border-t border-slate-800">
          <div className="p-3 bg-slate-950 rounded-lg border border-slate-800">
            <span className="text-[11px] font-semibold text-slate-400 block">Total Dispatched</span>
            <span className="text-xl font-bold font-mono tabular-nums text-white">{calls.length}</span>
          </div>
          <div className="p-3 bg-slate-950 rounded-lg border border-slate-800">
            <span className="text-[11px] font-semibold text-slate-400 block">Inputs Captured</span>
            <span className="text-xl font-bold font-mono tabular-nums text-emerald-400">
              {calls.filter((c) => Boolean(c.capturedDigits)).length}
            </span>
          </div>
          <div className="p-3 bg-slate-950 rounded-lg border border-slate-800">
            <span className="text-[11px] font-semibold text-slate-400 block">Voicemail Answered</span>
            <span className="text-xl font-bold font-mono tabular-nums text-orange-400">
              {calls.filter((c) => c.answeredBy === 'voicemail').length}
            </span>
          </div>
          <div className="p-3 bg-slate-950 rounded-lg border border-slate-800">
            <span className="text-[11px] font-semibold text-slate-400 block">Saved Recordings</span>
            <div className="flex items-baseline gap-2">
              <span className="text-xl font-bold font-mono tabular-nums text-cyan-400">
                {calls.filter((c) => Boolean(c.recordingUrl)).length}
              </span>
              {totalRecordingBytes > 0 && (
                <span className="text-[11px] font-mono tabular-nums text-slate-400">
                  {formatAudioBytes(totalRecordingBytes)}
                </span>
              )}
            </div>
          </div>
        </div>

        {deleteNotice && (
          <div
            className={`mt-4 px-3 py-2 rounded-lg border text-xs flex items-center justify-between gap-2 ${
              deleteNotice.type === 'success'
                ? 'bg-emerald-950/40 border-emerald-500/35 text-emerald-300'
                : 'bg-rose-950/40 border-rose-500/35 text-rose-300'
            }`}
          >
            <span>{deleteNotice.text}</span>
            <button
              type="button"
              onClick={() => setDeleteNotice(null)}
              className="text-[11px] underline opacity-80 hover:opacity-100 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}
      </div>

      {/* Filter and Search Bar */}
      <div className="flex flex-col sm:flex-row items-center justify-between gap-3 bg-slate-900 border border-slate-800 p-3 rounded-xl">
        <div className="relative w-full sm:w-72">
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Search phone, spoken talk, digits..."
            className="w-full pl-9 pr-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500"
          />
          <Search className="w-4 h-4 text-slate-500 absolute left-3 top-2.5 pointer-events-none" />
        </div>

        <div className="flex items-center gap-1 bg-slate-950 p-1 rounded-lg border border-slate-800 w-full sm:w-auto overflow-x-auto text-xs">
          {(['all', 'recorded', 'voicemail', 'completed', 'in-progress', 'failed'] as const).map((filter) => (
            <button
              key={filter}
              type="button"
              onClick={() => setStatusFilter(filter)}
              className={`px-3 py-1.5 rounded-md font-semibold capitalize transition-colors shrink-0 whitespace-nowrap cursor-pointer ${
                statusFilter === filter
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              {filter.replace('-', ' ')}
            </button>
          ))}
        </div>
      </div>

      {/* Table of Records */}
      <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-950 border-b border-slate-800 text-[11px] font-semibold text-slate-400">
              <tr>
                <th className="py-3 px-4">Recipient &amp; Answered By</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4">Captured Input &amp; Spoken Voice</th>
                <th className="py-3 px-4">Recorded Audio Playback</th>
                <th className="py-3 px-4">Timestamp</th>
                <th className="py-3 px-4 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {filteredCalls.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-10 text-center text-slate-400">
                    <PhoneCall className="w-8 h-8 mx-auto mb-2 opacity-40 text-indigo-400" />
                    <p className="font-medium text-slate-300">No telephony records match the query</p>
                  </td>
                </tr>
              ) : (
                filteredCalls.map((call) => {
                  const dateStr = new Date(call.createdAt).toLocaleString();
                  const transcripts = call.speechTranscripts || [];
                  const hasResponse =
                    call.capturedDigits || call.capturedSpeech || transcripts.length > 0;

                  return (
                    <tr
                      key={call.id}
                      className="hover:bg-slate-800/60 transition-colors cursor-pointer"
                      onClick={() => setInspectSession(call)}
                    >
                      <td className="py-3 px-4">
                        <div className="font-bold text-white font-mono tabular-nums">{call.to}</div>
                        <div className="flex flex-wrap items-center gap-1.5 mt-1 text-[11px]">
                          {call.answeredBy === 'voicemail' ? (
                            <span className="inline-flex items-center gap-1 font-semibold text-orange-300">
                              <Voicemail className="w-3 h-3 text-orange-400" />
                              <span>Voicemail Service</span>
                            </span>
                          ) : call.answeredBy === 'human' ? (
                            <span className="inline-flex items-center gap-1 font-semibold text-emerald-400">
                              <UserCheck className="w-3 h-3 text-emerald-400" />
                              <span>
                                {call.humanPickedUpAfterVoicemail
                                  ? 'Human Answered (After VM)'
                                  : 'Human Answered'}
                              </span>
                            </span>
                          ) : (
                            <span className="text-slate-400 font-mono">
                              {call.isSimulated
                                ? 'Simulator'
                                : (call.carrier || 'twilio').toUpperCase()}
                            </span>
                          )}
                        </div>
                      </td>

                      <td className="py-3 px-4">
                        <span
                          className={`inline-flex items-center gap-1 text-xs font-semibold capitalize ${
                            call.status === 'completed'
                              ? 'text-emerald-400'
                              : call.status === 'failed' || call.status === 'busy' || call.status === 'no-answer'
                              ? 'text-rose-400'
                              : 'text-amber-400'
                          }`}
                        >
                          {call.status}
                        </span>
                      </td>

                      <td className="py-3 px-4 max-w-xs">
                        {call.capturedDigits && (
                          <div className="flex items-center gap-1.5 text-emerald-400 font-semibold font-mono tabular-nums mb-1">
                            <span className="px-1.5 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/30">
                              [{call.capturedDigits}]
                            </span>
                            <span className="text-[11px]">Verified</span>
                          </div>
                        )}
                        {(transcripts.length > 0 || call.capturedSpeech) && (
                          <div className="flex items-start gap-1 text-cyan-300 font-medium">
                            <Mic className="w-3 h-3 text-cyan-400 shrink-0 mt-0.5" />
                            <span className="line-clamp-2 text-[11px]">
                              &ldquo;
                              {transcripts.length > 0
                                ? transcripts.map((t) => t.text).join(' · ')
                                : call.capturedSpeech}
                              &rdquo;
                            </span>
                          </div>
                        )}
                        {!hasResponse && <span className="text-slate-500 text-[11px]">No input</span>}
                      </td>

                      <td
                        className="py-2.5 px-3.5 min-w-[235px]"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {call.recordingUrl ? (
                          <div className="space-y-1.5">
                            <CompactAudioPlayer
                              src={call.recordingUrl}
                              durationHint={call.recordingDuration || call.duration}
                              sizeBytes={call.recordingSizeBytes}
                              compact={true}
                            />
                            {onDeleteRecording && (
                              <div className="flex items-center justify-end gap-1.5">
                                {confirmDeleteId === call.id ? (
                                  <>
                                    <span className="text-[10px] text-rose-300">
                                      Delete audio file?
                                    </span>
                                    <button
                                      type="button"
                                      disabled={deletingId === call.id}
                                      onClick={() => void handleConfirmDeleteRecording(call.id)}
                                      className="px-2 py-0.5 rounded bg-rose-600 hover:bg-rose-500 text-white text-[10px] font-semibold disabled:opacity-50 cursor-pointer"
                                    >
                                      {deletingId === call.id ? 'Deleting...' : 'Confirm'}
                                    </button>
                                    <button
                                      type="button"
                                      disabled={deletingId === call.id}
                                      onClick={() => setConfirmDeleteId(null)}
                                      className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 text-[10px] font-semibold cursor-pointer"
                                    >
                                      Cancel
                                    </button>
                                  </>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteId(call.id)}
                                    title="Delete audio file to free server space (keeps call record & transcript)"
                                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium text-slate-400 hover:text-rose-300 hover:bg-rose-950/40 transition-colors cursor-pointer"
                                  >
                                    <Trash2 className="w-3 h-3" />
                                    <span>Delete Recording</span>
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        ) : call.recordingStatus === 'recording' ? (
                          ['completed', 'failed', 'busy', 'no-answer'].includes(call.status) ? (
                            call.completedAt &&
                            Date.now() - new Date(call.completedAt).getTime() > 9000 ? (
                              <span className="text-slate-500 text-[11px]">No audio file</span>
                            ) : (
                              <span className="inline-flex items-center gap-1.5 text-[11px] text-amber-400 font-mono">
                                <span className="w-2 h-2 rounded-full bg-amber-400 animate-ping"></span>
                                <span>Finalizing HD audio...</span>
                              </span>
                            )
                          ) : (
                            <span className="inline-flex items-center gap-1.5 text-[11px] text-rose-400 font-mono">
                              <span className="w-2 h-2 rounded-full bg-rose-500 animate-ping"></span>
                              <span>Recording live...</span>
                            </span>
                          )
                        ) : (
                          <span className="text-slate-500 text-[11px]">No audio file</span>
                        )}
                      </td>

                      <td className="py-3 px-4 text-slate-400 font-mono tabular-nums text-[11px] whitespace-nowrap">
                        {dateStr}
                      </td>

                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelectCall(call);
                          }}
                          className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-indigo-600 text-slate-200 hover:text-white border border-slate-700 hover:border-indigo-500 font-semibold transition-colors cursor-pointer"
                        >
                          Load in Feed
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Inspect Session Modal */}
      {inspectSession && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/85 backdrop-blur-md">
          <div className="bg-slate-900 border border-slate-800 rounded-xl max-w-xl w-full p-5 shadow-2xl max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between pb-3 mb-3 border-b border-slate-800">
              <div className="flex items-center gap-2.5">
                <h3 className="text-sm font-bold text-white">
                  Call Session Telemetry &amp; Recording
                </h3>
                {inspectSession.answeredBy === 'voicemail' && (
                  <span className="inline-flex items-center gap-1 text-xs font-semibold text-orange-300">
                    <Voicemail className="w-3.5 h-3.5 text-orange-400" />
                    <span>Voicemail</span>
                  </span>
                )}
                {inspectSession.answeredBy === 'human' && (
                  <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-400">
                    <UserCheck className="w-3.5 h-3.5" />
                    <span>
                      {inspectSession.humanPickedUpAfterVoicemail ? 'Human (After VM)' : 'Human'}
                    </span>
                  </span>
                )}
              </div>
              <button
                onClick={() => setInspectSession(null)}
                className="text-xs px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-slate-300 hover:text-white cursor-pointer"
              >
                Close
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <div className="p-3 bg-slate-950 rounded-lg border border-slate-800 grid grid-cols-1 sm:grid-cols-2 gap-2">
                <div>
                  <span className="text-slate-400 font-mono text-[10px] block">Session ID</span>
                  <span className="font-mono text-slate-200 break-all">{inspectSession.id}</span>
                </div>
                <div>
                  <span className="text-slate-400 font-mono text-[10px] block">Target &amp; Carrier</span>
                  <span className="font-mono tabular-nums text-white">
                    {inspectSession.to} ({(inspectSession.carrier || 'twilio').toUpperCase()})
                  </span>
                </div>
              </div>

              {/* Recorded Audio Player inside Modal */}
              {inspectSession.recordingUrl && (
                <div className="p-3 bg-slate-950 rounded-lg border border-indigo-500/30 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-white flex items-center gap-1.5">
                      <Volume2 className="w-3.5 h-3.5 text-indigo-400" />
                      <span>
                        HD Voice Recording
                        {formatAudioBytes(inspectSession.recordingSizeBytes)
                          ? ` (${formatAudioBytes(inspectSession.recordingSizeBytes)})`
                          : ''}
                      </span>
                    </span>
                    <span className="text-[10px] font-mono text-emerald-400">
                      24kHz Wideband · Compact MP3
                    </span>
                  </div>
                  <CompactAudioPlayer
                    src={inspectSession.recordingUrl}
                    durationHint={inspectSession.recordingDuration || inspectSession.duration}
                    sizeBytes={inspectSession.recordingSizeBytes}
                  />
                  {onDeleteRecording && (
                    <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-800/80">
                      <span className="text-[11px] text-slate-400">
                        Removes only the audio file to free server space. Digits &amp; transcript stay saved.
                      </span>
                      {confirmDeleteId === inspectSession.id ? (
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            disabled={deletingId === inspectSession.id}
                            onClick={() => void handleConfirmDeleteRecording(inspectSession.id)}
                            className="px-2.5 py-1 rounded-md bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-semibold disabled:opacity-50 cursor-pointer"
                          >
                            {deletingId === inspectSession.id ? 'Deleting...' : 'Confirm Delete'}
                          </button>
                          <button
                            type="button"
                            disabled={deletingId === inspectSession.id}
                            onClick={() => setConfirmDeleteId(null)}
                            className="px-2.5 py-1 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px] font-semibold cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(inspectSession.id)}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-rose-950/50 hover:bg-rose-600 text-rose-300 hover:text-white border border-rose-500/35 text-[11px] font-semibold shrink-0 transition-colors cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>Delete Recording</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Spoken Voice Transcripts inside Modal */}
              {((inspectSession.speechTranscripts && inspectSession.speechTranscripts.length > 0) ||
                inspectSession.capturedSpeech) && (
                <div className="p-3 bg-slate-950 rounded-lg border border-cyan-500/30 space-y-1.5">
                  <span className="font-semibold text-cyan-300 flex items-center gap-1.5">
                    <Mic className="w-3.5 h-3.5" />
                    <span>Caller Spoken Voice &amp; Talks</span>
                  </span>
                  {inspectSession.speechTranscripts && inspectSession.speechTranscripts.length > 0 ? (
                    <div className="space-y-1 max-h-36 overflow-y-auto">
                      {inspectSession.speechTranscripts.map((t) => (
                        <div
                          key={t.id}
                          className="p-2 rounded bg-slate-900 border border-slate-800 flex items-start justify-between gap-2"
                        >
                          <span className="text-slate-200">&ldquo;{t.text}&rdquo;</span>
                          <span className="text-[10px] font-mono tabular-nums text-slate-400 shrink-0">
                            {new Date(t.timestamp).toLocaleTimeString()}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-slate-200">&ldquo;{inspectSession.capturedSpeech}&rdquo;</p>
                  )}
                </div>
              )}

              <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
                <span className="font-semibold text-slate-300 block">Chronological Events</span>
                {inspectSession.events.map((evt) => (
                  <div key={evt.id} className="p-2.5 bg-slate-950 rounded-lg border border-slate-800">
                    <div className="flex items-center justify-between text-[10px] text-slate-400">
                      <span className="font-bold text-white">[{evt.type}] {evt.title}</span>
                      <span className="font-mono tabular-nums">{new Date(evt.timestamp).toLocaleTimeString()}</span>
                    </div>
                    <p className="text-slate-400 text-xs mt-0.5">{evt.description}</p>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
