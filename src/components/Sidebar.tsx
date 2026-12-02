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
      metaTone: 'text-aurora font-semibold',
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
      metaTone: 'text-custard font-mono tabular-nums',
    },
    {
      id: 'settings' as NavTab,
      label: 'Carrier Settings',
      shortLabel: 'Carriers',
      icon: Sliders,
      meta: activeCarrier.charAt(0).toUpperCase() + activeCarrier.slice(1),
      metaTone: 'text-petrol-mist font-mono',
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
      <div className="p-4 border-b border-teal-line flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <img
            src="/favicon.svg?v=4"
            alt="VoiceDrop"
            className="w-8 h-8 rounded-lg shadow-sm shrink-0"
          />
          <div className="min-w-0">
            <div className="font-extrabold text-sm text-ice-white tracking-tight truncate">
              VoiceDrop
            </div>
            <div className="text-[11px] text-custard/80 truncate">
              Voice &amp; DTMF Console
            </div>
          </div>
        </div>

        {isDrawer && onCloseMobile && (
          <button
            type="button"
            onClick={onCloseMobile}
            aria-label="Close navigation menu"
            className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg bg-deep-teal-card text-cream hover:text-ice-white border border-teal-line transition-colors cursor-pointer"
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
          className="m-3 mb-1 p-2.5 rounded-lg bg-aurora/12 border border-aurora/45 text-ice-white cursor-pointer hover:bg-aurora/18 transition-colors flex items-center justify-between text-left"
        >
          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-aurora animate-pulse shrink-0"></span>
            <div className="text-xs font-semibold text-aurora">Active Call Live</div>
          </div>
          <Activity className="w-3.5 h-3.5 text-aurora shrink-0" />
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
                  ? 'bg-signal-orange text-tuxedo font-bold shadow-sm'
                  : 'text-cream/85 hover:text-ice-white hover:bg-deep-teal-hover'
              }`}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <Icon className="w-4 h-4 shrink-0" />
                <span className="truncate whitespace-nowrap">{item.label}</span>
              </div>

              {item.meta && (
                <span
                  className={`text-[11px] shrink-0 ml-2 whitespace-nowrap ${
                    isActive ? 'text-tuxedo/85 font-bold' : item.metaTone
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
      <div className="mx-2.5 mt-1 pt-3.5 pb-4 border-t border-teal-line space-y-3">
        <div className="px-1 text-[11px] font-semibold text-custard/80">
          Session Controls
        </div>

        {/* Recipient Phone Simulator Trigger */}
        <button
          type="button"
          onClick={handleSimulatorClick}
          className="w-full min-h-[40px] py-2 px-3 rounded-lg bg-petrol/45 hover:bg-petrol/75 text-ice-white text-xs font-semibold flex items-center justify-center gap-2 border border-teal-line-strong transition-colors cursor-pointer"
        >
          <Smartphone className="w-3.5 h-3.5 text-signal-orange-soft shrink-0" />
          <span className="whitespace-nowrap">Phone Simulator</span>
        </button>

        {/* Mode Selector */}
        <div className="grid grid-cols-2 gap-1 bg-tuxedo p-1 rounded-lg border border-teal-line text-[11px]">
          <button
            type="button"
            onClick={() => onToggleMode('simulator')}
            className={`min-h-[34px] py-1.5 rounded-md font-semibold transition-colors whitespace-nowrap cursor-pointer ${
              mode === 'simulator'
                ? 'bg-petrol-bright text-ice-white shadow-sm'
                : 'text-muted-mist hover:text-ice-white'
            }`}
          >
            Simulator
          </button>
          <button
            type="button"
            onClick={() => onToggleMode('live')}
            className={`min-h-[34px] py-1.5 rounded-md font-semibold transition-colors truncate px-1.5 cursor-pointer ${
              mode === 'live'
                ? 'bg-aurora text-tuxedo font-bold shadow-sm'
                : 'text-muted-mist hover:text-ice-white'
            }`}
          >
            {activeCarrier ? activeCarrier.charAt(0).toUpperCase() + activeCarrier.slice(1) : 'Carrier'}
          </button>
        </div>

        {/* Audio Toggle & Isolated Session Label */}
        <div className="flex items-center justify-between gap-2 text-xs text-muted-mist pt-1 px-1">
          <button
            type="button"
            onClick={onToggleSound}
            className="min-h-[36px] flex items-center gap-1.5 text-cream hover:text-ice-white transition-colors cursor-pointer"
          >
            {soundEnabled ? (
              <>
                <Volume2 className="w-3.5 h-3.5 text-aurora shrink-0" />
                <span className="whitespace-nowrap">Audio On</span>
              </>
            ) : (
              <>
                <VolumeX className="w-3.5 h-3.5 text-subtle-teal shrink-0" />
                <span className="whitespace-nowrap">Muted</span>
              </>
            )}
          </button>
          <span
            className="text-[11px] text-subtle-teal font-mono truncate max-w-[105px]"
            title="Isolated device session"
          >
            {deviceLabel || 'Private'}
          </span>
        </div>
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop Sticky Left Sidebar */}
      <aside className="hidden md:flex md:w-60 bg-deep-teal border-r border-teal-line flex-col shrink-0 select-none md:sticky md:top-0 md:h-screen md:overflow-y-auto">
        {sidebarContent(false)}
      </aside>

      {/* Mobile Slide-Over Navigation Drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 md:hidden flex">
          <div
            className="fixed inset-0 bg-tuxedo/80 backdrop-blur-sm"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <aside className="relative z-10 w-[280px] max-w-[85vw] h-full bg-deep-teal border-r border-teal-line shadow-2xl overflow-y-auto select-none">
            {sidebarContent(true)}
          </aside>
        </div>
      )}

      {/* Mobile Fixed Thumb-Zone Bottom Navigation Bar */}
      <nav
        aria-label="Primary mobile navigation"
        className="md:hidden fixed bottom-0 left-0 right-0 z-40 bg-deep-teal/95 backdrop-blur-md border-t border-teal-line pb-safe select-none"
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
                  isActive ? 'text-signal-orange-soft' : 'text-muted-mist hover:text-ice-white'
                }`}
              >
                <div className="relative">
                  <Icon className="w-5 h-5" />
                  {item.id === 'dispatcher' && isCallLive && (
                    <span className="absolute -top-0.5 -right-1.5 w-2 h-2 rounded-full bg-aurora animate-pulse" />
                  )}
                  {item.id === 'history' && callsCount > 0 && (
                    <span className="absolute -top-1.5 -right-3 min-w-[16px] h-4 px-1 rounded bg-tuxedo border border-teal-line text-[9px] font-mono tabular-nums text-custard flex items-center justify-center">
                      {callsCount > 99 ? '99+' : callsCount}
                    </span>
                  )}
                </div>
                <span className="leading-none truncate max-w-[74px]">{item.shortLabel}</span>
                {isActive && (
                  <span className="absolute top-0 left-3 right-3 h-0.5 bg-signal-orange rounded-b-full" />
                )}
              </button>
            );
          })}
        </div>
      </nav>
    </>
  );
};
