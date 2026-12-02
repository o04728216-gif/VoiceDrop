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
} from 'lucide-react';
import { CallSession } from '../types/telephony';
import { CompactAudioPlayer, formatAudioBytes } from './CompactAudioPlayer';

interface CallHistoryViewProps {
  calls: CallSession[];
  onSelectCall: (call: CallSession) => void;
  onRefresh?: () => Promise<void> | void;
}

export const CallHistoryView: React.FC<CallHistoryViewProps> = ({
  calls,
  onSelectCall,
  onRefresh,
}) => {
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<
    'all' | 'completed' | 'voicemail' | 'recorded' | 'in-progress' | 'failed'
  >('all');
  const [inspectSession, setInspectSession] = useState<CallSession | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);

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
      <div className="bg-deep-teal-card border border-teal-line rounded-xl p-5 lg:p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-extrabold text-ice-white tracking-tight mb-1">
              Call History, Voice Recordings &amp; Voicemail Detection
            </h2>
            <p className="text-xs text-cream/80">
              Play recorded call audio anytime, review spoken caller transcripts, inspect keypad entries, and review human vs. voicemail answers.
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {onRefresh && (
              <button
                type="button"
                onClick={handleRefresh}
                className="flex items-center gap-1.5 px-3 py-2 bg-petrol/50 hover:bg-petrol/80 text-ice-white border border-teal-line-strong rounded-lg text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin text-signal-orange-soft' : ''}`} />
                <span>Refresh</span>
              </button>
            )}
            <button
              type="button"
              onClick={exportJson}
              disabled={calls.length === 0}
              className="flex items-center gap-1.5 px-3 py-2 bg-tuxedo hover:bg-deep-teal-hover text-cream hover:text-ice-white border border-teal-line rounded-lg text-xs font-semibold transition-colors disabled:opacity-50 whitespace-nowrap cursor-pointer"
            >
              <Download className="w-3.5 h-3.5 text-custard" />
              <span>Export JSON</span>
            </button>
          </div>
        </div>

        {/* Quick Stats Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-5 pt-4 border-t border-teal-line">
          <div className="p-3 bg-tuxedo rounded-lg border border-teal-line">
            <span className="text-[11px] font-semibold text-muted-mist block">Total Dispatched</span>
            <span className="text-xl font-bold font-mono tabular-nums text-ice-white">{calls.length}</span>
          </div>
          <div className="p-3 bg-tuxedo rounded-lg border border-teal-line">
            <span className="text-[11px] font-semibold text-muted-mist block">Inputs Captured</span>
            <span className="text-xl font-bold font-mono tabular-nums text-aurora">
              {calls.filter((c) => Boolean(c.capturedDigits)).length}
            </span>
          </div>
          <div className="p-3 bg-tuxedo rounded-lg border border-teal-line">
            <span className="text-[11px] font-semibold text-muted-mist block">Voicemail Answered</span>
            <span className="text-xl font-bold font-mono tabular-nums text-signal-orange-soft">
              {calls.filter((c) => c.answeredBy === 'voicemail').length}
            </span>
          </div>
          <div className="p-3 bg-tuxedo rounded-lg border border-teal-line">
            <span className="text-[11px] font-semibold text-muted-mist block">Saved Recordings</span>
            <span className="text-xl font-bold font-mono tabular-nums text-petrol-mist">
              {calls.filter((c) => Boolean(c.recordingUrl)).length}
            </span>
          </div>
        </div>
      </div>

      {/* Filter and Search Bar */}
      <div className="flex flex-col sm:flex-row items-center justify-between gap-3 bg-deep-teal-card border border-teal-line p-3 rounded-xl">
        <div className="relative w-full sm:w-72">
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Search phone, spoken talk, digits..."
            className="w-full pl-9 pr-3 py-2 bg-tuxedo border border-teal-line rounded-lg text-xs text-ice-white placeholder-subtle-teal focus:outline-none focus:border-signal-orange"
          />
          <Search className="w-4 h-4 text-subtle-teal absolute left-3 top-2.5 pointer-events-none" />
        </div>

        <div className="flex items-center gap-1 bg-tuxedo p-1 rounded-lg border border-teal-line w-full sm:w-auto overflow-x-auto text-xs">
          {(['all', 'recorded', 'voicemail', 'completed', 'in-progress', 'failed'] as const).map((filter) => (
            <button
              key={filter}
              type="button"
              onClick={() => setStatusFilter(filter)}
              className={`px-3 py-1.5 rounded-md font-semibold capitalize transition-colors shrink-0 whitespace-nowrap cursor-pointer ${
                statusFilter === filter
                  ? 'bg-signal-orange text-tuxedo'
                  : 'text-muted-mist hover:text-ice-white'
              }`}
            >
              {filter.replace('-', ' ')}
            </button>
          ))}
        </div>
      </div>

      {/* Table of Records */}
      <div className="bg-deep-teal-card border border-teal-line rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-tuxedo border-b border-teal-line text-[11px] font-semibold text-custard">
              <tr>
                <th className="py-3 px-4">Recipient &amp; Answered By</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4">Captured Input &amp; Spoken Voice</th>
                <th className="py-3 px-4">Recorded Audio Playback</th>
                <th className="py-3 px-4">Timestamp</th>
                <th className="py-3 px-4 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-teal-line/70">
              {filteredCalls.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-10 text-center text-muted-mist">
                    <PhoneCall className="w-8 h-8 mx-auto mb-2 opacity-40 text-petrol-mist" />
                    <p className="font-medium text-cream/80">No telephony records match the query</p>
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
                      className="hover:bg-deep-teal-hover/65 transition-colors cursor-pointer"
                      onClick={() => setInspectSession(call)}
                    >
                      <td className="py-3 px-4">
                        <div className="font-bold text-ice-white font-mono tabular-nums">{call.to}</div>
                        <div className="flex flex-wrap items-center gap-1.5 mt-1 text-[11px]">
                          {call.answeredBy === 'voicemail' ? (
                            <span className="inline-flex items-center gap-1 font-semibold text-signal-orange-soft">
                              <Voicemail className="w-3 h-3 text-signal-orange" />
                              <span>Voicemail Service</span>
                            </span>
                          ) : call.answeredBy === 'human' ? (
                            <span className="inline-flex items-center gap-1 font-semibold text-aurora">
                              <UserCheck className="w-3 h-3 text-aurora" />
                              <span>
                                {call.humanPickedUpAfterVoicemail
                                  ? 'Human Answered (After VM)'
                                  : 'Human Answered'}
                              </span>
                            </span>
                          ) : (
                            <span className="text-muted-mist font-mono">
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
                              ? 'text-aurora'
                              : call.status === 'failed' || call.status === 'busy' || call.status === 'no-answer'
                              ? 'text-bordeaux-light'
                              : 'text-lemon'
                          }`}
                        >
                          {call.status}
                        </span>
                      </td>

                      <td className="py-3 px-4 max-w-xs">
                        {call.capturedDigits && (
                          <div className="flex items-center gap-1.5 text-aurora font-semibold font-mono tabular-nums mb-1">
                            <span className="px-1.5 py-0.5 rounded bg-aurora/12 border border-aurora/35">
                              [{call.capturedDigits}]
                            </span>
                            <span className="text-[11px]">Verified</span>
                          </div>
                        )}
                        {(transcripts.length > 0 || call.capturedSpeech) && (
                          <div className="flex items-start gap-1 text-petrol-mist font-medium">
                            <Mic className="w-3 h-3 text-petrol-mist shrink-0 mt-0.5" />
                            <span className="line-clamp-2 text-[11px]">
                              &ldquo;
                              {transcripts.length > 0
                                ? transcripts.map((t) => t.text).join(' · ')
                                : call.capturedSpeech}
                              &rdquo;
                            </span>
                          </div>
                        )}
                        {!hasResponse && <span className="text-subtle-teal text-[11px]">No input</span>}
                      </td>

                      <td
                        className="py-2.5 px-3.5 min-w-[235px]"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {call.recordingUrl ? (
                          <CompactAudioPlayer
                            src={call.recordingUrl}
                            durationHint={call.recordingDuration || call.duration}
                            sizeBytes={call.recordingSizeBytes}
                            compact={true}
                          />
                        ) : call.recordingStatus === 'recording' ? (
                          ['completed', 'failed', 'busy', 'no-answer'].includes(call.status) ? (
                            call.completedAt &&
                            Date.now() - new Date(call.completedAt).getTime() > 9000 ? (
                              <span className="text-subtle-teal text-[11px]">No audio file</span>
                            ) : (
                              <span className="inline-flex items-center gap-1.5 text-[11px] text-lemon font-mono">
                                <span className="w-2 h-2 rounded-full bg-lemon animate-ping"></span>
                                <span>Finalizing HD audio...</span>
                              </span>
                            )
                          ) : (
                            <span className="inline-flex items-center gap-1.5 text-[11px] text-bordeaux-light font-mono">
                              <span className="w-2 h-2 rounded-full bg-bordeaux-light animate-ping"></span>
                              <span>Recording live...</span>
                            </span>
                          )
                        ) : (
                          <span className="text-subtle-teal text-[11px]">No audio file</span>
                        )}
                      </td>

                      <td className="py-3 px-4 text-cream/75 font-mono tabular-nums text-[11px] whitespace-nowrap">
                        {dateStr}
                      </td>

                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelectCall(call);
                          }}
                          className="px-2.5 py-1.5 rounded-lg bg-petrol/55 hover:bg-signal-orange text-ice-white hover:text-tuxedo border border-teal-line-strong hover:border-signal-orange font-semibold transition-colors cursor-pointer"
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
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-tuxedo/85 backdrop-blur-md">
          <div className="bg-deep-teal-card border border-teal-line rounded-xl max-w-xl w-full p-5 shadow-2xl max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between pb-3 mb-3 border-b border-teal-line">
              <div className="flex items-center gap-2.5">
                <h3 className="text-sm font-extrabold text-ice-white">
                  Call Session Telemetry &amp; Recording
                </h3>
                {inspectSession.answeredBy === 'voicemail' && (
                  <span className="inline-flex items-center gap-1 text-xs font-semibold text-signal-orange-soft">
                    <Voicemail className="w-3.5 h-3.5 text-signal-orange" />
                    <span>Voicemail</span>
                  </span>
                )}
                {inspectSession.answeredBy === 'human' && (
                  <span className="inline-flex items-center gap-1 text-xs font-semibold text-aurora">
                    <UserCheck className="w-3.5 h-3.5" />
                    <span>
                      {inspectSession.humanPickedUpAfterVoicemail ? 'Human (After VM)' : 'Human'}
                    </span>
                  </span>
                )}
              </div>
              <button
                onClick={() => setInspectSession(null)}
                className="text-xs px-3 py-1.5 rounded-lg bg-tuxedo border border-teal-line text-cream hover:text-ice-white cursor-pointer"
              >
                Close
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <div className="p-3 bg-tuxedo rounded-lg border border-teal-line grid grid-cols-1 sm:grid-cols-2 gap-2">
                <div>
                  <span className="text-muted-mist font-mono text-[10px] block">Session ID</span>
                  <span className="font-mono text-custard break-all">{inspectSession.id}</span>
                </div>
                <div>
                  <span className="text-muted-mist font-mono text-[10px] block">Target &amp; Carrier</span>
                  <span className="font-mono tabular-nums text-ice-white">
                    {inspectSession.to} ({(inspectSession.carrier || 'twilio').toUpperCase()})
                  </span>
                </div>
              </div>

              {/* Recorded Audio Player inside Modal */}
              {inspectSession.recordingUrl && (
                <div className="p-3 bg-tuxedo rounded-lg border border-petrol-bright/50 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-ice-white flex items-center gap-1.5">
                      <Volume2 className="w-3.5 h-3.5 text-signal-orange-soft" />
                      <span>
                        HD Voice Recording
                        {formatAudioBytes(inspectSession.recordingSizeBytes)
                          ? ` (${formatAudioBytes(inspectSession.recordingSizeBytes)})`
                          : ''}
                      </span>
                    </span>
                    <span className="text-[10px] font-mono text-aurora">
                      24kHz Wideband · Compact MP3
                    </span>
                  </div>
                  <CompactAudioPlayer
                    src={inspectSession.recordingUrl}
                    durationHint={inspectSession.recordingDuration || inspectSession.duration}
                    sizeBytes={inspectSession.recordingSizeBytes}
                  />
                </div>
              )}

              {/* Spoken Voice Transcripts inside Modal */}
              {((inspectSession.speechTranscripts && inspectSession.speechTranscripts.length > 0) ||
                inspectSession.capturedSpeech) && (
                <div className="p-3 bg-tuxedo rounded-lg border border-petrol/70 space-y-1.5">
                  <span className="font-semibold text-petrol-mist flex items-center gap-1.5">
                    <Mic className="w-3.5 h-3.5" />
                    <span>Caller Spoken Voice &amp; Talks</span>
                  </span>
                  {inspectSession.speechTranscripts && inspectSession.speechTranscripts.length > 0 ? (
                    <div className="space-y-1 max-h-36 overflow-y-auto">
                      {inspectSession.speechTranscripts.map((t) => (
                        <div
                          key={t.id}
                          className="p-2 rounded bg-deep-teal border border-teal-line flex items-start justify-between gap-2"
                        >
                          <span className="text-cream">&ldquo;{t.text}&rdquo;</span>
                          <span className="text-[10px] font-mono tabular-nums text-muted-mist shrink-0">
                            {new Date(t.timestamp).toLocaleTimeString()}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-cream">&ldquo;{inspectSession.capturedSpeech}&rdquo;</p>
                  )}
                </div>
              )}

              <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
                <span className="font-semibold text-custard block">Chronological Events</span>
                {inspectSession.events.map((evt) => (
                  <div key={evt.id} className="p-2.5 bg-tuxedo rounded-lg border border-teal-line">
                    <div className="flex items-center justify-between text-[10px] text-muted-mist">
                      <span className="font-bold text-ice-white">[{evt.type}] {evt.title}</span>
                      <span className="font-mono tabular-nums">{new Date(evt.timestamp).toLocaleTimeString()}</span>
                    </div>
                    <p className="text-cream/75 text-xs mt-0.5">{evt.description}</p>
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
