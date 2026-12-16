/**
 * Browser half of dsh-bash-ucrt64: exposes bashPath and msys2Root in the DSH
 * Settings panel. The Host plugin's registration row declares those two
 * fields volatile, so editing them here updates future preset registrations
 * without editing cordis.patch.yml.
 */
window.__ModuleLoader__.load({
  id: 'dsh-bash-ucrt64',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'dsh-bash-ucrt64'
    const SETTINGS_NAMESPACE = 'bash-ucrt64-presets'

    const en = {
      nav: 'MSYS2 UCRT64 Bash',
      description: 'Set the MSYS2 UCRT64 bash executable and root used by the bash-ucrt64 agent preset. Changes apply to newly created sessions; existing sessions keep their preset revision.',
      bashPath: 'Bash executable',
      bashPathHint: 'Absolute path to the MSYS2 UCRT64 bash.exe. For confined sessions, point it at the isolated root with the patched msys-2.0.dll.',
      msys2Root: 'MSYS2 root',
      msys2RootHint: 'The MSYS2 installation root that contains usr/bin/bash.exe. It must match the bash path above.',
      save: 'Save',
      reset: 'Reset to defaults',
      saving: 'Saving...',
      loading: 'Loading configuration...',
      unavailable: 'This configuration is not available in the current profile.',
      saved: 'Saved. New sessions use the updated paths.',
      resetDone: 'Reset to the bundle defaults. New sessions use the default paths.',
      invalidPath: 'Enter absolute Windows paths for both fields (for example C:\\msys64).',
      rejected: 'The host rejected the change. Reload and try again.',
      failed: 'Could not save the configuration.',
    }

    const zh = {
      nav: 'MSYS2 UCRT64 Bash',
      description: '设置 bash-ucrt64 agent preset 使用的 MSYS2 UCRT64 bash 可执行文件和根目录。修改只影响新建会话；已有会话保持其创建时的 preset revision。',
      bashPath: 'Bash 可执行文件',
      bashPathHint: 'MSYS2 UCRT64 bash.exe 的绝对路径。受限会话应指向包含 patched msys-2.0.dll 的隔离根目录。',
      msys2Root: 'MSYS2 根目录',
      msys2RootHint: '包含 usr/bin/bash.exe 的 MSYS2 安装根目录，必须与上方 bash 路径匹配。',
      save: '保存',
      reset: '恢复默认值',
      saving: '保存中...',
      loading: '正在加载配置...',
      unavailable: '当前 profile 中无法使用此配置。',
      saved: '已保存。新建会话将使用更新后的路径。',
      resetDone: '已恢复为 bundle 默认值。新建会话将使用默认路径。',
      invalidPath: '两个字段都必须填写绝对 Windows 路径（例如 C:\\msys64）。',
      rejected: 'Host 拒绝了此次修改，请刷新后重试。',
      failed: '配置保存失败。',
    }

    const styles = {
      root: { display: 'grid', gap: '16px', padding: '4px 0', color: 'var(--dsw-alias-label-primary)', fontSize: '13px', lineHeight: '1.5' },
      description: { margin: 0, color: 'var(--dsw-alias-label-secondary)' },
      field: { display: 'grid', gap: '6px' },
      label: { fontWeight: 600 },
      input: {
        width: '100%',
        boxSizing: 'border-box',
        padding: '7px 9px',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
      },
      hint: { margin: 0, color: 'var(--dsw-alias-label-secondary)', fontSize: '12px' },
      actions: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' },
      button: {
        padding: '6px 12px',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        cursor: 'pointer',
      },
      primary: {
        padding: '6px 12px',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-brand-primary)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        cursor: 'pointer',
      },
      message: { margin: 0 },
      error: { margin: 0, color: 'var(--dsw-alias-state-error-primary)' },
      success: { margin: 0, color: 'var(--dsw-alias-state-success-primary)' },
    }

    function disabledStyle(style, disabled) {
      return disabled ? { ...style, opacity: 0.55, cursor: 'default' } : style
    }

    function isAbsoluteWindowsPath(value) {
      return /^[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value)
    }

    function Field(props) {
      return h(
        'div',
        { style: styles.field },
        h('label', { htmlFor: props.id, style: styles.label }, props.label),
        h('input', {
          id: props.id,
          type: 'text',
          value: props.value,
          onChange: props.onChange,
          disabled: props.disabled,
          spellCheck: false,
          autoComplete: 'off',
          style: disabledStyle(styles.input, props.disabled),
        }),
        h('p', { style: styles.hint }, props.hint),
      )
    }

    function BashUcrt64Settings(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key
      const controller = props.controller
      const [snapshot, setSnapshot] = React.useState(() => controller.getSnapshot())
      const [draft, setDraft] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [message, setMessage] = React.useState(null)

      React.useEffect(() => controller.subscribe(() => setSnapshot(controller.getSnapshot())), [controller])

      if (snapshot.status !== 'ready') {
        return h(
          'p',
          { style: styles.description },
          t(snapshot.status === 'unavailable' ? 'unavailable' : 'loading'),
        )
      }

      const value = snapshot.value ?? {}
      const current = {
        bashPath: typeof value.bashPath === 'string' ? value.bashPath : '',
        msys2Root: typeof value.msys2Root === 'string' ? value.msys2Root : '',
      }
      const fields = draft ?? current
      const user = snapshot.user
      const overridden = user !== null
        && typeof user === 'object'
        && (Object.prototype.hasOwnProperty.call(user, 'bashPath')
          || Object.prototype.hasOwnProperty.call(user, 'msys2Root'))
      const disabled = busy || !snapshot.writable
      const changed = fields.bashPath !== current.bashPath || fields.msys2Root !== current.msys2Root
      const valid = isAbsoluteWindowsPath(fields.bashPath) && isAbsoluteWindowsPath(fields.msys2Root)

      const edit = (field) => (event) => {
        const next = event.target.value
        setMessage(null)
        setDraft({ ...fields, [field]: next })
      }

      const save = async () => {
        const ops = []
        if (fields.bashPath !== current.bashPath) {
          ops.push({ op: 'set', path: ['bashPath'], value: fields.bashPath })
        }
        if (fields.msys2Root !== current.msys2Root) {
          ops.push({ op: 'set', path: ['msys2Root'], value: fields.msys2Root })
        }
        if (ops.length === 0) return
        setBusy(true)
        setMessage(null)
        try {
          const accepted = await controller.mutate(ops, snapshot.revision)
          if (accepted) {
            setDraft(null)
            setMessage('saved')
          } else {
            setMessage('rejected')
          }
        } catch (_error) {
          setMessage('failed')
        } finally {
          setBusy(false)
        }
      }

      const reset = async () => {
        setBusy(true)
        setMessage(null)
        try {
          const accepted = await controller.mutate(
            [{ op: 'unset', path: ['bashPath'] }, { op: 'unset', path: ['msys2Root'] }],
            snapshot.revision,
          )
          if (accepted) {
            setDraft(null)
            setMessage('resetDone')
          } else {
            setMessage('rejected')
          }
        } catch (_error) {
          setMessage('failed')
        } finally {
          setBusy(false)
        }
      }

      return h(
        'div',
        { style: styles.root },
        h('p', { style: styles.description }, t('description')),
        h(Field, {
          id: 'dsh-bash-ucrt64-bash-path',
          label: t('bashPath'),
          hint: t('bashPathHint'),
          value: fields.bashPath,
          onChange: edit('bashPath'),
          disabled,
        }),
        h(Field, {
          id: 'dsh-bash-ucrt64-msys2-root',
          label: t('msys2Root'),
          hint: t('msys2RootHint'),
          value: fields.msys2Root,
          onChange: edit('msys2Root'),
          disabled,
        }),
        !valid ? h('p', { role: 'alert', style: styles.error }, t('invalidPath')) : null,
        h(
          'div',
          { style: styles.actions },
          h(
            'button',
            {
              type: 'button',
              onClick: save,
              disabled: disabled || !changed || !valid,
              style: disabledStyle(styles.primary, disabled || !changed || !valid),
            },
            busy ? t('saving') : t('save'),
          ),
          h(
            'button',
            {
              type: 'button',
              onClick: reset,
              disabled: disabled || !overridden,
              style: disabledStyle(styles.button, disabled || !overridden),
            },
            t('reset'),
          ),
        ),
        message === null
          ? null
          : h(
              'p',
              {
                role: 'status',
                style: message === 'saved' || message === 'resetDone' ? styles.success : styles.error,
              },
              t(message),
            ),
      )
    }

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        const controller = ctx.configForms.get(SETTINGS_NAMESPACE)
        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'dsh-bash-ucrt64: settings locale')
        ctx.effect(() => ctx.configForms.whileServed([SETTINGS_NAMESPACE], () => ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'bash-ucrt64',
          order: 60,
          label: () => t('nav'),
          locale: NS,
          inject: () => ({ controller }),
        }, BashUcrt64Settings))), 'dsh-bash-ucrt64: settings page')
      },
    }
  },
})
