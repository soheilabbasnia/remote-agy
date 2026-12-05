import React, { useEffect, useState } from 'react';
import type { Project } from '@remote-agy/core';
import { EnvVaultDrawer } from './components/EnvVaultDrawer.js';
import { LiveConsoleDrawer } from './components/LiveConsoleDrawer.js';
import { LoginScreen } from './components/LoginScreen.js';
import { OnboardingWizard } from './components/OnboardingWizard.js';
import { OverviewView } from './components/OverviewView.js';
import { ProjectsView } from './components/ProjectsView.js';
import { TopBar } from './components/TopBar.js';
import { VmsAccountsView } from './components/VmsAccountsView.js';
import { apiFetch, clearSessionToken } from './lib/api.js';
import { useControlPlane } from './lib/store.js';

type NavView = 'overview' | 'projects' | 'vms';
type AuthState = 'checking' | 'unauthenticated' | 'authenticated';

export function App() {
  const [authState, setAuthState] = useState<AuthState>('checking');
  const [devMode, setDevMode] = useState(false);
  const cp = useControlPlane(authState === 'authenticated');
  const [view, setView] = useState<NavView>('overview');
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  const [envProject, setEnvProject] = useState<Project | null>(null);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardAutoChecked, setWizardAutoChecked] = useState(false);
  const [jobError, setJobError] = useState('');

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const code = params.get('code');
    const state = params.get('state');
    if (code && state && window.opener) {
      window.opener.postMessage({ type: 'cf-oauth-callback', code, state }, window.location.origin);
      window.close();
    }
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => {
    let cancelled = false;
    apiFetch<{ authenticated: boolean; devMode?: boolean }>('/api/auth/session')
      .then((res) => {
        if (cancelled) return;
        if (res.authenticated) {
          setDevMode(Boolean(res.devMode));
          setAuthState('authenticated');
        } else {
          setAuthState('unauthenticated');
        }
      })
      .catch(() => {
        if (!cancelled) {
          setAuthState('unauthenticated');
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleLogout = async () => {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // ignore
    }
    clearSessionToken();
    setAuthState('unauthenticated');
  };

  useEffect(() => {
    if (cp.state.connected && !wizardAutoChecked) {
      setWizardAutoChecked(true);
      if (cp.state.buckets.length === 0 && cp.state.devices.length === 0) {
        setWizardOpen(true);
      }
    }
  }, [cp.state.connected, cp.state.buckets.length, cp.state.devices.length, wizardAutoChecked]);

  const activeJob = cp.state.jobs.find((j) => j.status === 'running' || j.status === 'queued');

  const handleDispatchJob = (
    jobType: Parameters<typeof cp.dispatchJob>[0]['jobType'],
    targetId?: string,
    params?: Record<string, unknown>
  ) => {
    setJobError('');
    void cp
      .dispatchJob({ jobType, targetId, params })
      .then((res) => {
        if (!res.ok && res.error) setJobError(res.error);
      })
      .catch((err) => setJobError(err instanceof Error ? err.message : String(err)));
  };

  const navItems: Array<{ id: NavView; label: string }> = [
    { id: 'overview', label: 'Overview' },
    { id: 'projects', label: 'Projects & Env' },
    { id: 'vms', label: 'VMs, Accounts & R2' },
  ];

  if (authState === 'checking') {
    return (
      <div
        className="h-screen w-screen flex items-center justify-center font-mono text-sm"
        style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-secondary)' }}
      >
        Checking session...
      </div>
    );
  }

  if (authState === 'unauthenticated') {
    return (
      <LoginScreen
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        onLoginSuccess={() => setAuthState('authenticated')}
      />
    );
  }

  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden" style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-primary)' }}>
      <TopBar
        connected={cp.state.connected}
        devices={cp.state.devices}
        vms={cp.state.vms}
        activeJob={activeJob}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        onSyncAll={() => handleDispatchJob('sync_all')}
        onOpenWizard={() => setWizardOpen(true)}
        onLogout={devMode ? undefined : () => void handleLogout()}
      />

      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* Desktop Slim Sidebar */}
        <aside
          className="hidden md:flex w-64 flex-col border-r p-4 gap-1.5 shrink-0"
          style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
        >
          {navItems.map((item) => {
            const active = view === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setView(item.id)}
                className="w-full text-left px-3.5 py-2.5 text-sm font-medium rounded border transition-colors"
                style={{
                  backgroundColor: active ? 'var(--bg-elevated)' : 'transparent',
                  borderColor: active ? 'var(--border-active)' : 'transparent',
                  color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                }}
              >
                {item.label}
              </button>
            );
          })}
        </aside>

        {/* Main Scrollable Content */}
        <main className="flex-1 overflow-y-auto p-5 md:p-8 min-w-0">
          <div className="max-w-7xl mx-auto space-y-6">
            {jobError && (
              <div
                className="p-3.5 rounded border text-sm font-mono flex items-center justify-between"
                style={{ borderColor: 'var(--border-strong)', backgroundColor: 'var(--bg-surface)' }}
              >
                <span>[!] {jobError}</span>
                <button type="button" onClick={() => setJobError('')} className="px-2">
                  ×
                </button>
              </div>
            )}

            {view === 'overview' && (
              <OverviewView
                devices={cp.state.devices}
                vms={cp.state.vms}
                buckets={cp.state.buckets}
                snapshots={cp.state.snapshots}
                alerts={cp.state.alerts}
                oauthBanner={cp.state.oauthBanner}
                onDismissAlert={(id) => void cp.dismissAlert(id)}
                onClearOAuthBanner={cp.clearOAuthBanner}
                onDispatchJob={handleDispatchJob}
              />
            )}

            {view === 'projects' && (
              <ProjectsView
                projects={cp.state.projects}
                buckets={cp.state.buckets}
                devices={cp.state.devices}
                fsList={cp.state.fsList}
                onBrowseFs={cp.browseAgentFs}
                onAddProject={cp.addProject}
                onUpdateBucket={cp.updateProjectBucket}
                onDeleteProject={cp.deleteProject}
                onDispatchJob={handleDispatchJob}
                onOpenEnvDrawer={setEnvProject}
              />
            )}

            {view === 'vms' && (
              <VmsAccountsView
                vms={cp.state.vms}
                accounts={cp.state.accounts}
                githubAccounts={cp.state.githubAccounts}
                buckets={cp.state.buckets}
                devices={cp.state.devices}
                onSaveVm={cp.saveVm}
                onDeleteVm={cp.deleteVm}
                onAddBucket={cp.addBucket}
                onDeleteBucket={cp.deleteBucket}
                onConnectR2={(isPrimary) => handleDispatchJob('r2_connect', undefined, { isPrimary })}
                onApprovePair={cp.approvePair}
                onStartGitHubOAuth={cp.startGitHubOAuth}
                onPollGitHubOAuth={cp.pollGitHubOAuth}
                onSwitchGitHubAccount={cp.switchGitHubAccount}
                onRemoveGitHubAccount={cp.removeGitHubAccount}
                onDeleteAccount={cp.deleteAccount}
                getCloudflareAccounts={cp.getCloudflareAccounts}
                onStartCloudflareOAuth={cp.startCloudflareOAuth}
                onCompleteCloudflareOAuth={cp.completeCloudflareOAuth}
                onRevokeDevice={cp.revokeDevice}
                onDispatchJob={handleDispatchJob}
                getSettings={cp.getSettings}
                saveSettings={cp.saveSettings}
                getGitHubVault={cp.getGitHubVault}
                saveGitHubVault={cp.saveGitHubVault}
              />
            )}
          </div>
        </main>
      </div>

      {/* Collapsible Live Console Drawer */}
      <LiveConsoleDrawer
        logs={cp.state.logs}
        activeJob={activeJob}
        onCancelJob={cp.cancelJob}
        onClear={cp.clearLogs}
      />

      {/* Mobile Bottom Navigation */}
      <nav
        className="md:hidden h-14 border-t grid grid-cols-3 shrink-0"
        style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
      >
        {navItems.map((item) => {
          const active = view === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setView(item.id)}
              className="text-sm font-medium flex items-center justify-center"
              style={{
                color: active ? 'var(--text-primary)' : 'var(--text-muted)',
                borderTop: active ? '2px solid var(--text-primary)' : '2px solid transparent',
              }}
            >
              {item.label}
            </button>
          );
        })}
      </nav>

      {/* Slide-over Env Vault Drawer */}
      <EnvVaultDrawer
        project={envProject}
        onClose={() => setEnvProject(null)}
        getEnvBlobs={cp.getEnvBlobs}
        putEnvBlob={cp.putEnvBlob}
        onSyncEnv={(pid) => handleDispatchJob('pull', pid)}
      />

      {/* 4-Step Onboarding Wizard */}
      <OnboardingWizard
        open={wizardOpen}
        onClose={() => setWizardOpen(false)}
        onAddBucket={cp.addBucket}
        onApprovePair={cp.approvePair}
        onSaveVm={cp.saveVm}
      />
    </div>
  );
}
export default App;
