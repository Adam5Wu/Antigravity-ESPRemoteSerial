/**
 * Two-click confirmation controls backed by shared `TwoClickArmController`.
 */
import { TwoClickArmController } from '../../../shared/ui/twoClickArm.js';

export const CONFIRM_GUARD_MS = 250;
export const CONFIRM_TIMEOUT_MS = 1500;

export function createArmControlsRegistry({
  ttlMs = CONFIRM_TIMEOUT_MS,
  guardMs = CONFIRM_GUARD_MS,
  isBusy = () => false,
  TwoClickArmCtor = TwoClickArmController,
} = {}) {
  const controls = [];

  function createTwoClickControl({
    btn,
    labelEl,
    idleLabel,
    armedLabel,
    idleAria,
    armedAria,
    onDisarm = null,
  }) {
    if (btn) {
      btn.style?.setProperty?.('--two-click-ms', `${ttlMs}ms`);
    }
    const targetLabelEl = labelEl || btn?.querySelector?.('.confirm-label') || btn;
    let pendingConfirm = null;

    const resetVisualState = () => {
      ctrl.armed = false;
      ctrl.armedAt = 0;
      ctrl.armedKey = '';
      pendingConfirm = null;
      btn?.classList?.remove('armed');
      if (btn && idleAria) btn.setAttribute('aria-label', idleAria);
      if (targetLabelEl) targetLabelEl.textContent = idleLabel;
      if (onDisarm) onDisarm();
    };

    const armController = new TwoClickArmCtor({
      ttlMs,
      guardMs,
      onArm: (key, ctx) => {
        ctrl.armed = true;
        ctrl.armedAt = ctx.armedAt;
        ctrl.armedKey = String(key || '');
        btn?.classList?.remove('armed');
        void btn?.offsetWidth;
        btn?.classList?.add('armed');
        if (btn && armedAria) btn.setAttribute('aria-label', armedAria);
        if (targetLabelEl) targetLabelEl.textContent = armedLabel;
      },
      onCancel: () => {
        if (!ctrl.armed) return;
        resetVisualState();
      },
      onConfirm: () => {
        const cb = pendingConfirm;
        resetVisualState();
        if (typeof cb === 'function') {
          cb();
        }
      },
    });

    const ctrl = {
      armed: false,
      armedAt: 0,
      armedKey: '',
      disarm() {
        const wasArmed = ctrl.armed;
        if (ctrl.armedKey && armController.isArmed(ctrl.armedKey)) {
          armController.cancel(ctrl.armedKey, 'cancel');
        } else if (wasArmed) {
          resetVisualState();
        }
      },
      arm(key = '', onConfirmed = null) {
        for (const other of controls) {
          if (other !== ctrl) other.disarm();
        }
        const normKey = String(key || '');
        if (ctrl.armed) {
          ctrl.disarm();
        }
        pendingConfirm = typeof onConfirmed === 'function' ? onConfirmed : null;
        return armController.arm(normKey);
      },
      handleClick(key, onConfirmed) {
        if (!btn || btn.disabled || isBusy()) return 'ignored';
        const normKey = String(key || '');
        if (!ctrl.armed || ctrl.armedKey !== normKey || !armController.isArmed(normKey)) {
          return ctrl.arm(normKey, onConfirmed);
        }
        pendingConfirm = typeof onConfirmed === 'function' ? onConfirmed : pendingConfirm;
        return armController.trigger(normKey);
      },
      destroy() {
        pendingConfirm = null;
        armController.destroy();
        ctrl.armed = false;
        ctrl.armedAt = 0;
        ctrl.armedKey = '';
      },
    };

    controls.push(ctrl);
    return ctrl;
  }

  function disarmAllTwoClick() {
    for (const ctrl of controls) {
      ctrl.disarm();
    }
  }

  function destroy() {
    for (const ctrl of controls) {
      ctrl.destroy();
    }
    controls.length = 0;
  }

  return {
    createTwoClickControl,
    disarmAllTwoClick,
    destroy,
  };
}
