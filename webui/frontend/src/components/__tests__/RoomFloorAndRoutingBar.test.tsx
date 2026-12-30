import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { RoomFloorAndRoutingBar } from '../cockpit/RoomFloorAndRoutingBar';

describe('RoomFloorAndRoutingBar (#2450)', () => {
  it('renders routing badge and idle floor state accurately', () => {
    render(
      <RoomFloorAndRoutingBar
        roomId="room-1"
        activeSpeakerId={null}
        floorQueueCount={0}
        routingBadge="LOCAL"
        estopActive={false}
        onMuteAudio={vi.fn()}
        onStopAgentTask={vi.fn()}
        onHardwareEstop={vi.fn()}
      />
    );

    expect(screen.getByText('Floor: Idle')).toBeDefined();
    expect(screen.getByTestId('routing-badge').textContent).toBe('LOCAL');
    expect(screen.getByRole('button', { name: 'Mute Audio' })).toHaveProperty('disabled', true);
  });

  it('triggers distinct 3-way stop callbacks independently', () => {
    const handleMute = vi.fn();
    const handleCancel = vi.fn();
    const handleEstop = vi.fn();

    render(
      <RoomFloorAndRoutingBar
        roomId="room-1"
        activeSpeakerId="agent-architect"
        floorQueueCount={2}
        routingBadge="HYBRID"
        estopActive={false}
        onMuteAudio={handleMute}
        onStopAgentTask={handleCancel}
        onHardwareEstop={handleEstop}
      />
    );

    expect(screen.getByText('agent-architect')).toBeDefined();
    expect(screen.getByText('Queued: 2')).toBeDefined();
    expect(screen.getByTestId('routing-badge').textContent).toBe('HYBRID');

    // Click Mute Audio
    fireEvent.click(screen.getByRole('button', { name: 'Mute Audio' }));
    expect(handleMute).toHaveBeenCalledWith('agent-architect');
    expect(handleCancel).not.toHaveBeenCalled();
    expect(handleEstop).not.toHaveBeenCalled();

    // Click Cancel Work
    fireEvent.click(screen.getByRole('button', { name: 'Cancel Agent Work' }));
    expect(handleCancel).toHaveBeenCalledWith('agent-architect');
    expect(handleEstop).not.toHaveBeenCalled();

    // Click E-Stop
    fireEvent.click(screen.getByRole('button', { name: 'Hardware Emergency Stop' }));
    expect(handleEstop).toHaveBeenCalledTimes(1);
  });

  it('renders active e-stop state when estopActive is true', () => {
    render(
      <RoomFloorAndRoutingBar
        roomId="room-1"
        activeSpeakerId={null}
        floorQueueCount={0}
        routingBadge="CLOUD"
        estopActive={true}
        onMuteAudio={vi.fn()}
        onStopAgentTask={vi.fn()}
        onHardwareEstop={vi.fn()}
      />
    );

    expect(screen.getByText('E-STOP ACTIVE')).toBeDefined();
  });
});
