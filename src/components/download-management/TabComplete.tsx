import React from 'react';
import { DownloadList } from './DownloadList';

export const TabComplete: React.FC = () => {
  return (
    <DownloadList
      batchActions={['remove']}
      filter={(t) => ['complete'].includes(t.status)}
    />
  );
};
