/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useId } from 'react';
import { CloseIcon, CodeIcon, DeviceIcon, ShieldIcon } from '../components/Icons.js';
import { Switch } from '../components/Switch.js';

export interface SettingsScreenProps {
  sensitiveActionAlerts: boolean;
  onToggleSensitiveActionAlerts: () => void;
  onDeviceModel: boolean;
  onToggleOnDeviceModel: () => void;
  onDeviceModelSupported: boolean;
  /** Run WebMCP tools through sandboxed JavaScript scripts instead of one call at a time. */
  codeMode?: boolean;
  onToggleCodeMode?: () => void;
  /** A response is being generated, which the model and execution mode must not change under. */
  responseInProgress?: boolean;
  onClose: () => void;
}

/**
 * SettingsScreen Component
 * Presents settings options for permissions, execution mode, and model selection.
 */
export function SettingsScreen({
  sensitiveActionAlerts,
  onToggleSensitiveActionAlerts,
  onDeviceModel,
  onToggleOnDeviceModel,
  onDeviceModelSupported,
  codeMode = false,
  onToggleCodeMode = () => {},
  responseInProgress = false,
  onClose,
}: SettingsScreenProps) {
  const alertsDescId = useId();
  const modelDescId = useId();
  const modelLockedId = useId();
  const codeModeDescId = useId();
  const codeModeLockedId = useId();
  const modelLocked = onDeviceModelSupported && responseInProgress;

  return (
    <div className="settings-view">
      <div className="settings-card">
        {/* Header */}
        <div className="settings-card__header">
          <h1 className="settings-title">Settings</h1>
          <button
            type="button"
            className="settings-close-btn"
            onClick={onClose}
            aria-label="Close settings"
            title="Close settings"
          >
            <CloseIcon size={20} color="var(--color-blue-title)" />
          </button>
        </div>

        {/* Permissions Section */}
        <div className="settings-section">
          <h2 className="settings-section__title">Permissions</h2>

          <div className="settings-item">
            <div className="settings-item__icon">
              <ShieldIcon size={24} color="var(--color-on-surface-variant)" />
            </div>
            <div className="settings-item__content">
              <span className="settings-item__title">Sensitive action alerts</span>
              <p id={alertsDescId} className="settings-item__desc">
                Get a prompt before tools make changes to your data or accounts. Some external tools may not support this.
              </p>
            </div>
            <div className="settings-item__control">
              <Switch
                checked={sensitiveActionAlerts}
                onChange={onToggleSensitiveActionAlerts}
                aria-label="Sensitive action alerts"
                aria-describedby={alertsDescId}
              />
            </div>
          </div>
        </div>

        {/* Tools Section */}
        <div className="settings-section">
          <h2 className="settings-section__title">Tools</h2>

          <div className="settings-item">
            <div className="settings-item__icon">
              <CodeIcon size={24} color="var(--color-on-surface-variant)" />
            </div>
            <div className="settings-item__content">
              <span className="settings-item__title">Code mode</span>
              <p id={codeModeDescId} className="settings-item__desc">
                Let the model run sandboxed JavaScript to chain page tool calls across navigations.
              </p>
              {responseInProgress && (
                <p id={codeModeLockedId} className="settings-item__desc">
                  Can be changed once the current response has finished.
                </p>
              )}
            </div>
            <div className="settings-item__control">
              <Switch
                checked={codeMode}
                onChange={onToggleCodeMode}
                disabled={responseInProgress}
                aria-label="Code mode"
                aria-describedby={responseInProgress ? `${codeModeDescId} ${codeModeLockedId}` : codeModeDescId}
              />
            </div>
          </div>
        </div>

        {/* Model Section */}
        <div className="settings-section">
          <h2 className="settings-section__title">Model</h2>

          <div className="settings-item">
            <div className="settings-item__icon">
              <DeviceIcon size={24} color="var(--color-on-surface-variant)" />
            </div>
            <div className="settings-item__content">
              <span className="settings-item__title">On-device model</span>
              <p id={modelDescId} className="settings-item__desc">
                {onDeviceModelSupported
                  ? 'Run the model in your browser with the Prompt API, instead of sending prompts and page data to the backend server. No API key needed.'
                  : 'Unavailable: this browser does not expose the Prompt API. Prompts go to the backend server.'}
              </p>
              {modelLocked && (
                <p id={modelLockedId} className="settings-item__desc">
                  Can be changed once the current response has finished.
                </p>
              )}
            </div>
            <div className="settings-item__control">
              <Switch
                checked={onDeviceModel}
                onChange={onToggleOnDeviceModel}
                disabled={!onDeviceModelSupported || responseInProgress}
                aria-label="On-device model"
                aria-describedby={modelLocked ? `${modelDescId} ${modelLockedId}` : modelDescId}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
