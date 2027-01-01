import React, { useEffect, useState } from 'react';
import type { Project } from '@remote-agy/core';
import { AdminPanel } from './components/AdminPanel.js';
import { EnvVaultDrawer } from './components/EnvVaultDrawer.js';
import { LiveConsoleDrawer } from './components/LiveConsoleDrawer.js';
import { LoginScreen } from './components/LoginScreen.js';
import { OnboardingWizard } from './components/OnboardingWizard.js';
import { OverviewView } from './components/OverviewView.js';
import { ProjectsView } from './components/ProjectsView.js';
import { TelegramView } from './components/TelegramView.js';
import { TopBar } from './components/TopBar.js';
import { VmsAccountsView } from './components/VmsAccountsView.js';
import { apiFetch, clearSessionToken } from './lib/api.js';
import { useControlPlane } from './lib/store.js';

type NavView = 'overview' | 'projects' | 'vms' | 'telegram';
type AuthState = 'checking' | 'unauthenticated' | 'authenticated';

export function App() {
  const [authState, setAuthState] = useState<AuthState>('checking');
  const [devMode, setDevMode] = useState(false);
  const [currentUser, setCurrentUser] = useState<{ sub: string; username: string; role: 'admin' | 'user' } | null>(null);
  const cp = useControlPlane(authState === 'authenticated' && currentUser?.role !== 'admin');
  const [view, setView] = useState<NavView>('overview');
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  const [envProject, setEnvProject] = useState<Project | null>(null);
  const [jobError, setJobError] = useState('');
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardDismissed, setWizardDismissed] = useState(false);
  const wizardStorageKey = currentUser?.sub ? `ragy_wizard_done:${currentUser.sub}` : '';

  useEffect(() => {
    if (!wizardStorageKey) return;
    try {
      if (localStorage.getItem(wizardStorageKey) === '1') {
        setWizardDismissed(true);
      } else {
        setWizardDismissed(false);
      }
    } catch {
      // ignore
    }
  }, [wizardStorageKey]);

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
    apiFetch<{
      authenticated: boolean;
      devMode?: boolean;
      user?: { sub: string; username?: string; role?: 'admin' | 'user' };
    }>('/api/auth/session')
      .then((res) => {
        if (cancelled) return;
        if (res.authenticated) {
          setDevMode(Boolean(res.devMode));
          setCurrentUser(
            res.user
              ? {
                  sub: res.user.sub,
                  username: res.user.username || res.user.sub,
                  role: res.user.role === 'user' ? 'user' : 'admin',
                }
              : null
          );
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
    setCurrentUser(null);
    setAuthState('unauthenticated');
  };

  const activeJob = cp.state.jobs.find((j) => j.status === 'running' || j.status === 'queued');

  const handleDispatchJob = (
    jobType: Parameters<typeof cp.dispatchJob>[0]['jobType'],
    targetId?: string,
    params?: Record<string, unknown>,
    deviceId?: string
  ) => {
    setJobError('');
    void cp
      .dispatchJob({ jobType, targetId, deviceId, params })
      .then((res) => {
        if (!res.ok && res.error) setJobError(res.error);
      })
      .catch((err) => setJobError(err instanceof Error ? err.message : String(err)));
  };

  useEffect(() => {
    if (
      authState === 'authenticated' &&
      cp.state.connected &&
      !wizardDismissed &&
      (cp.state.vms.length === 0 || cp.state.buckets.length === 0)
    ) {
      setWizardOpen(true);
    }
  }, [authState, cp.state.connected, cp.state.vms.length, cp.state.buckets.length, wizardDismissed]);

  const navItems: Array<{ id: NavView; label: string; shortLabel: string }> = [
    { id: 'overview', label: 'Home', shortLabel: 'Home' },
    { id: 'vms', label: 'Connectors', shortLabel: 'Connectors' },
    { id: 'projects', label: 'Projects', shortLabel: 'Projects' },
    { id: 'telegram', label: 'Telegram', shortLabel: 'Telegram' },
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
        onLoginSuccess={(user) => {
          setCurrentUser(user ?? null);
          setAuthState('authenticated');
        }}
      />
    );
  }

  if (currentUser?.role === 'admin' && !devMode) {
    return (
      <AdminPanel
        currentUsername={currentUser.username}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        onLogout={() => void handleLogout()}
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
        <main className="flex-1 overflow-y-auto overflow-x-hidden p-3.5 sm:p-5 md:p-8 pb-24 md:pb-8 min-w-0">
          <div className="max-w-7xl mx-auto space-y-5 sm:space-y-6">
            {!wizardDismissed && (cp.state.vms.length === 0 || cp.state.buckets.length === 0) && (
              <div
                className="p-3.5 rounded border text-xs sm:text-sm font-mono flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
                style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-surface)' }}
              >
                <span style={{ color: 'var(--text-secondary)' }}>
                  Complete setup (VM + Backblaze B2 + Antigravity login) to get started.
                </span>
                <button
                  type="button"
                  onClick={() => setWizardOpen(true)}
                  className="px-3.5 py-2 min-h-[38px] text-xs font-mono font-medium rounded border shrink-0"
                  style={{
                    backgroundColor: 'var(--btn-pri-bg)',
                    color: 'var(--btn-pri-text)',
                    borderColor: 'var(--btn-pri-bg)',
                  }}
                >
                  Open Setup Wizard
                </button>
              </div>
            )}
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
                fsPick={cp.state.fsPick}
                onBrowseFs={cp.browseAgentFs}
                onPickFs={cp.pickAgentFs}
                onClearFsPick={cp.clearFsPick}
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
                onApprovePair={cp.approvePair}
                onStartGitHubOAuth={cp.startGitHubOAuth}
                onPollGitHubOAuth={cp.pollGitHubOAuth}
                onSwitchGitHubAccount={cp.switchGitHubAccount}
                onRemoveGitHubAccount={cp.removeGitHubAccount}
                onDeleteAccount={cp.deleteAccount}
                onRevokeDevice={cp.revokeDevice}
                onDispatchJob={handleDispatchJob}
                getSettings={cp.getSettings}
                saveSettings={cp.saveSettings}
                getGitHubVault={cp.getGitHubVault}
                saveGitHubVault={cp.saveGitHubVault}
              />
            )}

            {view === 'telegram' && (
              <TelegramView
                config={cp.state.telegramConfig}
                items={cp.state.telegramItems}
                devices={cp.state.devices}
                onSaveConfig={cp.saveTelegramConfig}
                onDisconnectBot={cp.disconnectTelegramBot}
                onAddAllowedId={cp.addTelegramAllowedId}
                onRemoveAllowedId={cp.removeTelegramAllowedId}
                onRetryItem={cp.retryTelegramItem}
                onDeleteItem={cp.deleteTelegramItem}
                onClearItems={cp.clearTelegramItems}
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

      {/* Mobile Floating Bottom Dock */}
      <div
        className="md:hidden fixed bottom-0 inset-x-0 z-30 px-3 pt-2 pointer-events-none"
        style={{ paddingBottom: 'max(0.75rem, env(safe-area-inset-bottom))' }}
      >
        <nav
          aria-label="Mobile navigation"
          className="pointer-events-auto mx-auto max-w-md grid grid-cols-4 gap-1 p-1.5 rounded-2xl border shadow-lg"
          style={{
            backgroundColor: 'color-mix(in srgb, var(--bg-surface) 88%, transparent)',
            backdropFilter: 'blur(16px)',
            WebkitBackdropFilter: 'blur(16px)',
            borderColor: 'var(--border-strong)',
          }}
        >
          {navItems.map((item) => {
            const active = view === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setView(item.id)}
                className="flex flex-col items-center justify-center gap-0.5 py-2 px-1 rounded-xl min-h-[48px] transition-all active:scale-95"
                style={{
                  backgroundColor: active ? 'var(--btn-pri-bg)' : 'transparent',
                  color: active ? 'var(--btn-pri-text)' : 'var(--text-secondary)',
                }}
              >
                <span aria-hidden="true" className="w-4 h-4 flex items-center justify-center">
                  {item.id === 'overview' && (
                    <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="3" y="3" width="7" height="7" rx="1" />
                      <rect x="14" y="3" width="7" height="7" rx="1" />
                      <rect x="3" y="14" width="7" height="7" rx="1" />
                      <rect x="14" y="14" width="7" height="7" rx="1" />
                    </svg>
                  )}
                  {item.id === 'vms' && (
                    <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="2" y="4" width="20" height="7" rx="1.5" />
                      <rect x="2" y="13" width="20" height="7" rx="1.5" />
                      <circle cx="6.5" cy="7.5" r="0.8" fill="currentColor" />
                      <circle cx="6.5" cy="16.5" r="0.8" fill="currentColor" />
                    </svg>
                  )}
                  {item.id === 'projects' && (
                    <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
                    </svg>
                  )}
                  {item.id === 'telegram' && (
                    <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M22 2L11 13" />
                      <path d="M22 2l-7 20-4-9-9-4 20-7z" />
                    </svg>
                  )}
                </span>
                <span className="text-[11px] font-mono font-medium leading-none whitespace-nowrap">
                  {item.shortLabel}
                </span>
              </button>
            );
          })}
        </nav>
      </div>

      {/* Setup Wizard Popup */}
      <OnboardingWizard
        open={wizardOpen}
        onClose={() => {
          setWizardOpen(false);
          setWizardDismissed(true);
          if (wizardStorageKey) {
            try {
              localStorage.setItem(wizardStorageKey, '1');
            } catch {
              // ignore
            }
          }
        }}
        existingVms={cp.state.vms}
        existingBuckets={cp.state.buckets}
        onAddBucket={cp.addBucket}
        onSaveVm={cp.saveVm}
        onApprovePair={cp.approvePair}
        onProvisionVm={(slug) => handleDispatchJob('provision_vm', slug, { slug })}
      />

      {/* Slide-over Env Vault Drawer */}
      <EnvVaultDrawer
        project={envProject}
        onClose={() => setEnvProject(null)}
        getEnvBlobs={cp.getEnvBlobs}
        putEnvBlob={cp.putEnvBlob}
        onSyncEnv={(pid) => handleDispatchJob('pull', pid)}
      />
    </div>
  );
}
export default App;
