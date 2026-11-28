/* @hc-patch
 * id:      hc-0.47.2-statusbar-retry
 * target:  script:11
 * mode:    eval
 * requires: >=0.47.0 <0.48.0
 * percent: 0
 * user:    状态栏刷新更稳了
 * user-detail: 打开旧楼层时如果渲染失败，会自动再试一次。
 * note:    示例补丁（percent:0 = 不发布）。状态栏刷新失败时重试一次，并给空状态补占位。
 */

(function () {
  const TAG = '[hcx:statusbar-retry]';

  // 手艺 1：包住卡自己挂的全局函数
  const orig = window.__grayStatusRefresh;
  if (typeof orig === 'function' && !orig.__hcxWrapped) {
    const wrapped = function (...args) {
      try { return orig.apply(this, args); }
      catch (e) {
        console.warn(TAG, '刷新失败，重试一次', e && e.message);
        try { return orig.apply(this, args); }
        catch (e2) { console.warn(TAG, '重试仍失败', e2 && e2.message); }
      }
    };
    wrapped.__hcxWrapped = true;
    window.__grayStatusRefresh = wrapped;
    log('已接管 __grayStatusRefresh');
  } else if (typeof orig !== 'function') {
    log('没有 __grayStatusRefresh（卡版本不匹配，跳过）');
  }

  // 手艺 2：盯 DOM 就地修补
  const seen = new WeakSet();
  const fix = () => {
    document.querySelectorAll('#hc-status').forEach(box => {
      if (seen.has(box)) return;
      seen.add(box);
      box.setAttribute('data-hcx', '1');
    });
  };
  fix();
  const mo = new MutationObserver(() => { try { fix(); } catch (_) {} });
  try { mo.observe(document.body, { childList: true, subtree: true }); } catch (_) {}
  setTimeout(() => { try { mo.disconnect(); } catch (_) {} }, 60000);
})();
