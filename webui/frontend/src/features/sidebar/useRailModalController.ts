/**
 * Controller hook for mutually exclusive sidebar modal dialogs (#2449).
 *
 * Centralizes modal open/close state, preventing top-level re-render cascading
 * and extracting modal coordination logic out of AgentSidebar.tsx.
 */

import { useState, useCallback } from 'react';

export type ActiveRailModal =
  | { kind: 'none' }
  | { kind: 'rename_agent'; agentId: string; initialName: string }
  | { kind: 'agent_folder'; agentId: string; agentLabel: string }
  | { kind: 'section_folder'; sectionId: string; sectionName: string }
  | { kind: 'skill_picker'; agentId: string }
  | { kind: 'mcp_picker'; agentId: string }
  | { kind: 'confirm_delete_agent'; agentId: string; displayName: string };

export interface RailModalController {
  activeModal: ActiveRailModal;
  openModal: (modal: Exclude<ActiveRailModal, { kind: 'none' }>) => void;
  closeModal: () => void;
  isOpen: (kind: ActiveRailModal['kind']) => boolean;
}

export function useRailModalController(): RailModalController {
  const [activeModal, setActiveModal] = useState<ActiveRailModal>({ kind: 'none' });

  const openModal = useCallback((modal: Exclude<ActiveRailModal, { kind: 'none' }>) => {
    setActiveModal(modal);
  }, []);

  const closeModal = useCallback(() => {
    setActiveModal({ kind: 'none' });
  }, []);

  const isOpen = useCallback(
    (kind: ActiveRailModal['kind']) => activeModal.kind === kind,
    [activeModal.kind]
  );

  return { activeModal, openModal, closeModal, isOpen };
}
