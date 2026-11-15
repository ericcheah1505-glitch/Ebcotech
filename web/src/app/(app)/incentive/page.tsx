'use client';

import { useState } from 'react';
import { useAuth } from '@/lib/auth';
import { PageHeader } from '@/components/AppShell';
import { IncentiveReportView, InstalledModelsView, usePeriod } from '@/components/Reports';
import { Chips, Screen } from '@/components/ui';

// Phone tab "Incentive" (salesmen: "Installed"), with the same Incentive / Installed models switch as the app.
export default function Incentive() {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const [view, setView] = useState<'incentive' | 'models'>(isAdmin ? 'incentive' : 'models');
  const { range, picker } = usePeriod();
  return (
    <>
      <PageHeader title={isAdmin ? 'Incentive' : 'Installed'} />
      <Screen wide>
        {isAdmin && (
          <div className="lg:hidden">
            <Chips
              options={[
                { value: 'incentive', label: '💰 Incentive' },
                { value: 'models', label: '🚪 Installed models' },
              ]}
              value={view}
              onChange={setView}
            />
          </div>
        )}
        {picker}
        {isAdmin && view === 'incentive' ? <IncentiveReportView range={range} /> : <InstalledModelsView range={range} />}
      </Screen>
    </>
  );
}
