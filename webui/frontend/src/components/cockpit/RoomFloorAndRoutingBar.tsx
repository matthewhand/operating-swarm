/**
 * RoomFloorAndRoutingBar (#2450)
 *
 * Touch-compliant status and emergency control bar for the synchronized Swarm cockpit:
 * - Surfaces active room speaker and queued floor requests (#2370 / #2373).
 * - Displays truthful LOCAL / HYBRID / CLOUD capability routing badge (#2371).
 * - Provides distinct 44px touch buttons for Audio Mute, Cancel Agent Work, and Hardware E-Stop (#2379).
 */

import React from 'react';

export interface RoomFloorAndRoutingBarProps {
  roomId: string;
  activeSpeakerId: string | null;
  floorQueueCount: number;
  routingBadge: 'LOCAL' | 'HYBRID' | 'CLOUD';
  estopActive: boolean;
  onMuteAudio: (participantId: string) => void;
  onStopAgentTask: (participantId: string) => void;
  onHardwareEstop: () => void;
}

export const RoomFloorAndRoutingBar: React.FC<RoomFloorAndRoutingBarProps> = ({
  roomId,
  activeSpeakerId,
  floorQueueCount,
  routingBadge,
  estopActive,
  onMuteAudio,
  onStopAgentTask,
  onHardwareEstop,
}) => {
  const badgeClasses =
    routingBadge === 'LOCAL'
      ? 'bg-emerald-950/60 text-emerald-300 border-emerald-700/60'
      : routingBadge === 'HYBRID'
      ? 'bg-amber-950/60 text-amber-300 border-amber-700/60'
      : 'bg-sky-950/60 text-sky-300 border-sky-700/60';

  return (
    <div
      role="region"
      aria-label="Room Floor and Routing Controls"
      data-room-id={roomId}
      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-neutral-900 border-b border-neutral-800 text-xs text-neutral-200 select-none"
    >
      {/* Left: Speaker and Queue Status */}
      <div className="flex items-center gap-3">
        <div className="flex items-center gap-1.5">
          <span
            className={`w-2.5 h-2.5 rounded-full ${
              activeSpeakerId ? 'bg-emerald-400 animate-pulse' : 'bg-neutral-600'
            }`}
            aria-hidden="true"
          />
          <span className="font-medium text-neutral-300">
            {activeSpeakerId ? (
              <>
                Speaking: <strong className="text-white">{activeSpeakerId}</strong>
              </>
            ) : (
              'Floor: Idle'
            )}
          </span>
        </div>

        {floorQueueCount > 0 && (
          <span
            className="px-2 py-0.5 rounded-full bg-neutral-800 text-neutral-400 font-mono text-[11px] border border-neutral-700"
            aria-label={`${floorQueueCount} queued floor requests`}
          >
            Queued: {floorQueueCount}
          </span>
        )}

        {/* Routing Privacy Badge */}
        <span
          data-testid="routing-badge"
          className={`px-2 py-0.5 rounded text-[11px] font-semibold tracking-wider border uppercase ${badgeClasses}`}
        >
          {routingBadge}
        </span>
      </div>

      {/* Right: Distinct 3-Way Stop Controls with WCAG >=44px touch targets */}
      <div className="flex items-center gap-2">
        <button
          type="button"
          aria-label="Mute Audio"
          disabled={!activeSpeakerId}
          onClick={() => {
            if (activeSpeakerId) onMuteAudio(activeSpeakerId);
          }}
          onKeyDown={(e) => {
            if ((e.key === 'Enter' || e.key === ' ') && activeSpeakerId) {
              e.preventDefault();
              onMuteAudio(activeSpeakerId);
            }
          }}
          className="min-h-[44px] min-w-[44px] px-3 py-2 rounded bg-neutral-800 hover:bg-neutral-700 active:bg-neutral-600 disabled:opacity-40 disabled:pointer-events-none text-neutral-200 font-medium transition-colors border border-neutral-700 focus:outline-none focus:ring-2 focus:ring-neutral-400"
        >
          Mute Audio
        </button>

        <button
          type="button"
          aria-label="Cancel Agent Work"
          disabled={!activeSpeakerId}
          onClick={() => {
            if (activeSpeakerId) onStopAgentTask(activeSpeakerId);
          }}
          onKeyDown={(e) => {
            if ((e.key === 'Enter' || e.key === ' ') && activeSpeakerId) {
              e.preventDefault();
              onStopAgentTask(activeSpeakerId);
            }
          }}
          className="min-h-[44px] min-w-[44px] px-3 py-2 rounded bg-amber-950/80 hover:bg-amber-900 active:bg-amber-800 disabled:opacity-40 disabled:pointer-events-none text-amber-200 font-medium transition-colors border border-amber-800 focus:outline-none focus:ring-2 focus:ring-amber-500"
        >
          Cancel Work
        </button>

        <button
          type="button"
          aria-label="Hardware Emergency Stop"
          onClick={onHardwareEstop}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onHardwareEstop();
            }
          }}
          className={`min-h-[44px] min-w-[44px] px-3.5 py-2 rounded font-bold transition-colors border focus:outline-none focus:ring-2 focus:ring-rose-500 ${
            estopActive
              ? 'bg-rose-700 text-white border-rose-500 animate-pulse'
              : 'bg-rose-950 hover:bg-rose-900 active:bg-rose-800 text-rose-200 border-rose-800'
          }`}
        >
          {estopActive ? 'E-STOP ACTIVE' : 'E-STOP'}
        </button>
      </div>
    </div>
  );
};
