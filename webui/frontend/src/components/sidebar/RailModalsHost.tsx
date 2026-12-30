/**
 * RailModalsHost (#2449)
 *
 * Dedicated host component for sidebar dialogs and modals, driven by
 * `useRailModalController`. Separates modal rendering from the rail scroller
 * and prevents unnecessary scroller re-renders on dialog state changes.
 */

import React from 'react';
import SectionFolderDialog from '../SectionFolderDialog';
import { RailModalController } from '../../features/sidebar/useRailModalController';

export interface RailModalsHostProps {
  controller: RailModalController;
  getSectionFolder?: (sectionId: string) => string;
  onApplySectionFolder?: (sectionId: string, folder: string) => void;
}

export const RailModalsHost: React.FC<RailModalsHostProps> = ({
  controller,
  getSectionFolder,
  onApplySectionFolder,
}) => {
  const { activeModal, closeModal } = controller;

  if (activeModal.kind === 'section_folder') {
    const currentFolder = getSectionFolder ? getSectionFolder(activeModal.sectionId) : '';
    return (
      <SectionFolderDialog
        open={true}
        sectionName={activeModal.sectionName}
        value={currentFolder}
        onClose={closeModal}
        onSubmit={(folder) => {
          if (onApplySectionFolder) {
            onApplySectionFolder(activeModal.sectionId, folder);
          }
          closeModal();
        }}
      />
    );
  }

  return null;
};

export default RailModalsHost;
