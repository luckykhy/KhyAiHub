'use strict';

/**
 * Ink ErrorBoundary — one failed region must not take down the whole screen.
 *
 * Wraps a sibling component (sidebar / footer / prompt / main region). When a
 * child throws during render, only that region is replaced by a single red
 * placeholder; the rest of the tree (including the input) keeps working.
 * Pressing Enter (or e) expands the full error text.
 */

const React = require('react');
const inkRuntime = require('../inkRuntime');
const {
  reportComponentError,
  getComponentErrorSnapshot,
  subscribeComponentErrors,
  errorLogPath,
} = require('../tuiErrorLog');

const h = React.createElement;

function useComponentErrorState() {
  const [state, setState] = React.useState(() => getComponentErrorSnapshot());
  React.useEffect(
    () => subscribeComponentErrors(() => setState(getComponentErrorSnapshot())),
    []
  );
  return state;
}

function ErrorFallback({ label, error, interactive, componentStack }) {
  const [expanded, setExpanded] = React.useState(false);
  const rt = inkRuntime.get();
  const { Text, useInput } = rt;
  const onKey = React.useCallback(
    (input, key) => {
      if ((key && key.return) || input === 'e') {
        setExpanded((v) => !v);
      }
    },
    []
  );
  if (typeof useInput === 'function') {
    useInput(onKey, { isActive: !!interactive });
  }
  if (!expanded) {
    return h(Text, { color: 'red' }, `⚠ ${label}渲染失败（Enter 查看错误）`);
  }
  const message = error && (error.message || String(error));
  const detail = [String(message || '未知错误'), error && error.stack ? String(error.stack) : '', componentStack || '']
    .filter(Boolean)
    .join('\n')
    .split('\n');
  return h(
    React.Fragment,
    null,
    ...detail.map((line, i) =>
      h(Text, { key: 'eb' + i, color: i === 0 ? 'red' : 'gray' }, line)
    ),
    h(Text, { dimColor: true }, `（按 e 收起 · 详情写入 ${errorLogPath()}）`)
  );
}

class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null, componentStack: '' };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    const label = this.props.name || '组件';
    reportComponentError(label, error, this.props.phase || 'render');
    this.setState({
      componentStack: (info && info.componentStack) || '',
    });
  }

  render() {
    if (this.state.error) {
      return h(ErrorFallback, {
        label: this.props.name || '组件',
        error: this.state.error,
        interactive: this.props.interactive !== false,
        componentStack: this.state.componentStack,
      });
    }
    return this.props.children;
  }
}

module.exports = ErrorBoundary;
module.exports.ErrorBoundary = ErrorBoundary;
module.exports.ErrorFallback = ErrorFallback;
module.exports.useComponentErrorState = useComponentErrorState;
