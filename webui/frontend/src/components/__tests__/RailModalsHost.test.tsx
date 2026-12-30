import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, renderHook, act } from '@testing-library/react';
import { RailModalsHost } from '../sidebar/RailModalsHost';
import { useRailModalController } from '../../features/sidebar/useRailModalController';

describe('useRailModalController & RailModalsHost (#2449)', () => {
  it('transitions activeModal state cleanly via controller hook', () => {
    const { result } = renderHook(() => useRailModalController());
    expect(result.current.activeModal.kind).toBe('none');
    expect(result.current.isOpen('section_folder')).toBe(false);

    act(() => {
      result.current.openModal({
        kind: 'section_folder',
        sectionId: 'sec-1',
        sectionName: 'Backend Team',
      });
    });

    expect(result.current.activeModal.kind).toBe('section_folder');
    expect(result.current.isOpen('section_folder')).toBe(true);

    act(() => {
      result.current.closeModal();
    });

    expect(result.current.activeModal.kind).toBe('none');
  });

  it('renders SectionFolderDialog when activeModal is section_folder', () => {
    const mockController = {
      activeModal: {
        kind: 'section_folder' as const,
        sectionId: 'sec-alpha',
        sectionName: 'Alpha Section',
      },
      openModal: vi.fn(),
      closeModal: vi.fn(),
      isOpen: vi.fn().mockReturnValue(true),
    };

    const handleApply = vi.fn();

    render(
      <RailModalsHost
        controller={mockController}
        getSectionFolder={() => '/home/dev/project'}
        onApplySectionFolder={handleApply}
      />
    );

    expect(screen.getByLabelText('Folder for Alpha Section')).toBeDefined();

    // Click cancel to close
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mockController.closeModal).toHaveBeenCalled();
  });
});
