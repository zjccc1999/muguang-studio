import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps { children: ReactNode; }
interface ErrorBoundaryState { failed: boolean; }

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('幕光 AI 页面渲染失败', error, info.componentStack);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="page-container" role="alert">
        <section className="panel empty-state" style={{ margin: '64px auto', maxWidth: 600 }}>
          <h2>页面暂时无法显示</h2>
          <p>页面加载或显示时发生异常。已保存的项目与任务不受影响，可以重新加载后继续。</p>
          <div className="page-heading-actions">
            <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>重新加载</button>
            <a className="btn btn-secondary" href="/">返回首页</a>
          </div>
        </section>
      </div>
    );
  }
}
