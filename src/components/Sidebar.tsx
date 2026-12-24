import React from 'react';
import {
  KeyRound,
  Grid3X3,
  History,
  Sliders,
  Volume2,
  VolumeX,
  Smartphone,
  Activity,
  X,
  Headphones,
  Mic,
  MicOff,
} from 'lucide-react';
import { CallSession, ServerConfig, TelephonyCarrier } from '../types/telephony';

export type NavTab = 'dispatcher' | 'keypad' | 'history' | 'settings';

interface SidebarProps {
  currentTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  serverConfig: ServerConfig | null;
  activeSession: CallSession | null;
  soundEnabled: boolean;
  onToggleSound: () => void;
  mode: 'live' | 'simulator';
  onToggleMode: (mode: 'live' | 'simulator') => void;
  onOpenSimulator: () => void;
  callsCount: number;
  activeCarrier?: TelephonyCarrier;
  deviceLabel?: string;
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
  canUseTwoWayLiveAudio?: boolean;
  isVoicemailMuted?: boolean;
  listenLiveActive?: boolean;
  liveMicActive?: boolean;
  liveMicLevel?: number;
  liveAudioError?: string | null;
  onToggleListenLive?: () => void;
  onToggleLiveMic?: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  currentTab,
  onSelectTab,
  activeSession,
  soundEnabled,
  onToggleSound,
  mode,
  onToggleMode,
  onOpenSimulator,
  callsCount,
  activeCarrier = 'twilio',
  deviceLabel,
  mobileOpen = false,
  onCloseMobile,
  canUseTwoWayLiveAudio = false,
  isVoicemailMuted = false,
  listenLiveActive = false,
  liveMicActive = false,
  liveMicLevel = 0,
  liveAudioError = null,
  onToggleListenLive,
  onToggleLiveMic,
}) => {
  const isCallLive =
    activeSession &&
    ['queued', 'initiating', 'ringing', 'in-progress', 'collecting-input', 'awaiting-operator'].includes(
      activeSession.status
    );

  const navItems = [
    {
      id: 'dispatcher' as NavTab,
      label: 'Code Collector',
      shortLabel: 'Collector',
      icon: KeyRound,
      meta: isCallLive ? 'Live' : null,
      metaTone: 'text-emerald-400 font-semibold',
    },
    {
      id: 'keypad' as NavTab,
      label: 'DTMF Keypad',
      shortLabel: 'Keypad',
      icon: Grid3X3,
      meta: null,
      metaTone: '',
    },
    {
      id: 'history' as NavTab,
      label: 'Call Records',
      shortLabel: 'Records',
      icon: History,
      meta: callsCount > 0 ? String(callsCount) : null,
      metaTone: 'text-slate-400 font-mono tabular-nums',
    },
    {
      id: 'settings' as NavTab,
      label: 'Carrier Settings',
      shortLabel: 'Carriers',
      icon: Sliders,
      meta: activeCarrier.charAt(0).toUpperCase() + activeCarrier.slice(1),
      metaTone: 'text-indigo-400 font-mono',
    },
  ];

  const handleNavClick = (tab: NavTab) => {
    onSelectTab(tab);
    onCloseMobile?.();
  };

  const handleSimulatorClick = () => {
    onCloseMobile?.();
    onOpenSimulator();
  };

  const sidebarContent = (isDrawer: boolean) => (
    <div className="flex flex-col h-full">
      {/* Brand Header */}
      <div className="p-4 border-b border-slate-800 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <img
            src="/favicon.svg?v=3"
            alt="VoiceDrop"
            className="w-8 h-8 rounded-lg shadow-sm shrink-0"
          />
          <div className="min-w-0">
            <div className="font-bold text-sm text-white tracking-tight truncate">
              VoiceDrop
            </div>
            <div className="text-[11px] text-slate-400 truncate">
              Voice &amp; DTMF Console
            </div>
          </div>
        </div>

        {isDrawer && onCloseMobile && (
          <button
            type="button"
            onClick={onCloseMobile}
            aria-label="Close navigation menu"
            className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg bg-slate-800 text-slate-300 hover:text-white border border-slate-700 transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      {/* Live Call Alert Banner in Sidebar if call is active */}
      {isCallLive && (
        <button
          type="button"
          onClick={() => handleNavClick('dispatcher')}
          className="m-3 mb-1 p-2.5 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-white cursor-pointer hover:bg-emerald-500/15 transition-colors flex items-center justify-between text-left"
        >
          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse shrink-0"></span>
            <div className="text-xs font-semibold text-emerald-400">Active Call Live</div>
          </div>
          <Activity className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
        </button>
      )}

      {/* Navigation Menu */}
      <nav className="p-2.5 space-y-1">
        {navItems.map((item) => {
          const Icon = item.icon;
          const isActive = currentTab === item.id;

          return (
            <button
              key={item.id}
              type="button"
              onClick={() => handleNavClick(item.id)}
              className={`w-full min-h-[42px] flex items-center justify-between px-3 py-2 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
                isActive
                  ? 'bg-indigo-600 text-white font-semibold shadow-sm'
                  : 'text-slate-300 hover:text-white hover:bg-slate-800'
              }`}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <Icon className="w-4 h-4 shrink-0" />
                <span className="truncate whitespace-nowrap">{item.label}</span>
              </div>

              {item.meta && (
                <span
                  className={`text-[11px] shrink-0 ml-2 whitespace-nowrap ${
                    isActive ? 'text-indigo-100 font-semibold' : item.metaTone
                  }`}
                >
                  {item.meta}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      {/* Session Controls — Directly below Carrier Settings */}
      <div className="mx-2.5 mt-1 pt-3.5 pb-4 border-t border-slate-800 space-y-3">
        <div className="px-1 text-[11px] font-semibold text-slate-400">
          Session Controls
        </div>

        {/* Recipient Phone Simulator Trigger */}
        <button
          type="button"
          onClick={handleSimulatorClick}
          className="w-full min-h-[40px] py-2 px-3 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/30 text-indigo-300 text-xs font-semibold flex items-center justify-center gap-2 border border-indigo-500/30 transition-colors cursor-pointer"
        >
          <Smartphone className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
          <span className="whitespace-nowrap">Phone Simulator</span>
        </button>

        {/* Mode Selector */}
        <div className="grid grid-cols-2 gap-1 bg-slate-950 p-1 rounded-lg border border-slate-800 text-[11px]">
          <button
            type="button"
            onClick={() => onToggleMode('simulator')}
            className={`min-h-[34px] py-1.5 rounded-md font-semibold transition-colors whitespace-nowrap cursor-pointer ${
              mode === 'simulator'
                ? 'bg-indigo-600 text-white shadow-sm'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            Simulator
          </button>
          <button
            type="button"
            onClick={() => onToggleMode('live')}
            className={`min-h-[34px] py-1.5 rounded-md font-semibold transition-colors truncate px-1.5 cursor-pointer ${
              mode === 'live'
                ? 'bg-emerald-600 text-white font-semibold shadow-sm'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            {activeCarrier ? activeCarrier.charAt(0).toUpperCase() + activeCarrier.slice(1) : 'Carrier'}
          </button>
        </div>

        {/* Audio Toggle & Isolated Session Label */}
        <div className="flex items-center justify-between gap-2 text-xs text-slate-400 pt-1 px-1">
          <button
            type="button"
            onClick={onToggleSound}
            className="min-h-[36px] flex items-center gap-1.5 text-slate-300 hover:text-white transition-colors cursor-pointer"
          >
            {soundEnabled ? (
              <>
                <Volume2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                <span className="whitespace-nowrap">Audio On</span>
              </>
            ) : (
              <>
                <VolumeX className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                <span className="whitespace-nowrap">Muted</span>
              </>
            )}
          </button>
          <span
            className="text-[11px] text-slate-500 font-mono truncate max-w-[105px]"
            title="Isolated device session"
          >
            {deviceLabel || 'Private'}
          </span>
        </div>
      </div>

      {/* Live Two-Way Audio Controls (Always accessible in Side Menu) */}
      <div className="mx-2.5 pt-3.5 pb-4 border-t border-slate-800 space-y-2.5">
        <div className="flex items-center justify-between px-1">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-300">
            <Headphones
              className={`w-3.5 h-3.5 shrink-0 ${
                listenLiveActive || liveMicActive ? 'text-emerald-400' : 'text-indigo-400'
              }`}
            />
            <span>Live Audio</span>
          </div>
          <span
            className={`text-[10px] font-mono ${
              liveMicActive
                ? 'text-rose-400 font-semibold'
                : listenLiveActive
                ? 'text-emerald-400 font-semibold'
                : canUseTwoWayLiveAudio
                ? 'text-indigo-300'
                : 'text-slate-500'
            }`}
          >
            {liveMicActive
              ? 'On Air'
              : listenLiveActive
              ? 'Listening'
              : canUseTwoWayLiveAudio
              ? 'Ready'
              : 'Off'}
          </span>
        </div>

        {/* Listen Live Toggle (strictly manual On/Off) */}
        <button
          type="button"
          onClick={() => onToggleListenLive?.()}
          className={`w-full min-h-[38px] px-3 py-1.5 rounded-lg border text-xs font-semibold flex items-center justify-between transition-colors cursor-pointer ${
            listenLiveActive
              ? 'bg-emerald-600/20 hover:bg-emerald-600/30 border-emerald-500/60 text-emerald-300'
              : 'bg-slate-950 hover:bg-slate-800 border-slate-700 text-slate-200'
          }`}
          title="Manually toggle live speaker monitoring during a call (never turns on automatically or interrupts prompts)"
        >
          <span className="flex items-center gap-2 min-w-0">
            {listenLiveActive ? (
              <Volume2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            ) : (
              <VolumeX className="w-3.5 h-3.5 shrink-0" />
            )}
            <span className="truncate">Listen Live</span>
          </span>
          <span className="text-[10px] font-mono uppercase tracking-wider shrink-0">
            {listenLiveActive ? 'On' : 'Off'}
          </span>
        </button>

        {/* Talk Live (Send My Mic) Toggle (strictly manual On/Off) */}
        <button
          type="button"
          onClick={() => onToggleLiveMic?.()}
          className={`w-full min-h-[38px] px-3 py-1.5 rounded-lg border text-xs font-semibold flex items-center justify-between transition-colors cursor-pointer ${
            liveMicActive
              ? 'bg-rose-600 hover:bg-rose-500 border-rose-400 text-white'
              : 'bg-indigo-600/20 hover:bg-indigo-600/30 border-indigo-500/40 text-indigo-200'
          }`}
          title={
            isVoicemailMuted
              ? 'Voicemail detected — mic stays paused until a live human picks up'
              : 'Manually toggle live microphone during a call (never turns on automatically; pauses prompts while active)'
          }
        >
          <span className="flex items-center gap-2 min-w-0">
            {liveMicActive ? (
              <MicOff className="w-3.5 h-3.5 shrink-0" />
            ) : (
              <Mic className="w-3.5 h-3.5 shrink-0" />
            )}
            <span className="truncate">Talk Live</span>
          </span>
          <span className="text-[10px] font-mono uppercase tracking-wider shrink-0">
            {liveMicActive ? 'On' : 'Off'}
          </span>
        </button>

        {/* Live Mic Level Meter */}
        <div className="px-1 pt-0.5 space-y-1">
          <div className="flex items-center justify-between text-[10px] font-mono text-slate-400">
            <span>Mic Level</span>
            <span className="tabular-nums">
              {liveMicActive ? `${Math.round(liveMicLevel * 100)}%` : '0%'}
            </span>
          </div>
          <div className="w-full h-1.5 bg-slate-950 border border-slate-800 rounded-full overflow-hidden">
            <div
              className={`h-full transition-[width] duration-75 ${
                liveMicActive ? 'bg-emerald-400' : 'bg-slate-700'
              }`}
              style={{
                width: liveMicActive ? `${Math.max(4, Math.round(liveMicLevel * 100))}%` : '0%',
              }}
            />
          </div>
        </div>

        {liveAudioError && (
          <p className="text-[10px] text-rose-300 bg-rose-950/40 border border-rose-900/60 rounded-lg px-2 py-1.5 leading-snug">
            {liveAudioError}
          </p>
        )}
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop Sticky Left Sidebar */}
      <aside className="hidden md:flex md:w-60 bg-slate-900 border-r border-slate-800 flex-col shrink-0 select-none md:sticky md:top-0 md:h-screen md:overflow-y-auto">
        {sidebarContent(false)}
      </aside>

      {/* Mobile Slide-Over Navigation Drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 md:hidden flex">
          <div
            className="fixed inset-0 bg-slate-950/80 backdrop-blur-sm"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <aside className="relative z-10 w-[280px] max-w-[85vw] h-full bg-slate-900 border-r border-slate-800 shadow-2xl overflow-y-auto select-none">
            {sidebarContent(true)}
          </aside>
        </div>
      )}

      {/* Mobile Fixed Thumb-Zone Bottom Navigation Bar */}
      <nav
        aria-label="Primary mobile navigation"
        className="md:hidden fixed bottom-0 left-0 right-0 z-40 bg-slate-900/95 backdrop-blur-md border-t border-slate-800 pb-safe select-none"
      >
        <div className="grid grid-cols-4 h-14">
          {navItems.map((item) => {
            const Icon = item.icon;
            const isActive = currentTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectTab(item.id)}
                className={`relative flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium transition-colors cursor-pointer ${
                  isActive ? 'text-indigo-400' : 'text-slate-400 hover:text-white'
                }`}
              >
                <div className="relative">
                  <Icon className="w-5 h-5" />
                  {item.id === 'dispatcher' && isCallLive && (
                    <span className="absolute -top-0.5 -right-1.5 w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
                  )}
                  {item.id === 'history' && callsCount > 0 && (
                    <span className="absolute -top-1.5 -right-3 min-w-[16px] h-4 px-1 rounded bg-slate-950 border border-slate-700 text-[9px] font-mono tabular-nums text-slate-300 flex items-center justify-center">
                      {callsCount > 99 ? '99+' : callsCount}
                    </span>
                  )}
                </div>
                <span className="leading-none truncate max-w-[74px]">{item.shortLabel}</span>
                {isActive && (
                  <span className="absolute top-0 left-3 right-3 h-0.5 bg-indigo-500 rounded-b-full" />
                )}
              </button>
            );
          })}
        </div>
      </nav>
    </>
  );
};
