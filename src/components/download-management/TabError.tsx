import React from 'react';
import { DownloadList } from './DownloadList';

export const TabError: React.FC = () => {
  return (
    <DownloadList
      batchActions={['retry', 'remove']}
      filter={(t) => ['error'].includes(t.status)}
    />
  );
};
