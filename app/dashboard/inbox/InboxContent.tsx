'use client';

import { useState } from 'react';
import type { InboxApi } from './api';
import InboxView from './InboxView';
import type { InboxFilter } from './grouping';
import { useInbox } from './useInbox';

export default function InboxContent({
  preferredTeamId = null,
  initialFilter = 'all',
  api,
}: {
  preferredTeamId?: string | null;
  /** From `?kind=` (the counts of the overview link here with one) */
  initialFilter?: InboxFilter;
  api?: InboxApi;
}) {
  const [showDone, setShowDone] = useState(false);
  const [filter, setFilter] = useState<InboxFilter>(initialFilter);
  const data = useInbox({
    preferredTeamId,
    includeDone: showDone,
    // For the state of each project: a finding of one that is not being checked says so
    withProjects: true,
    ...(api ? { api } : {}),
  });
  return (
    <InboxView
      data={data}
      showDone={showDone}
      onShowDoneChange={setShowDone}
      filter={filter}
      onFilterChange={setFilter}
    />
  );
}
