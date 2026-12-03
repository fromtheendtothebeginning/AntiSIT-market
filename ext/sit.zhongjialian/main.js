// 微信 Short Link（#小程序://…）快捷入口。
//
// 说明：Short Link 只在微信内可打开，外部 App 没有合法方式把它转成
// URL Scheme / URL Link（后者必须由小程序自己的 access_token 生成）。
// 所以这个拓展做两件事：把码复制到剪贴板、拉起微信；用户粘贴到聊天里点开。

const APP_NAME = '众家联智能';
const SHORT_LINK = '#小程序://众家联智能/bqWvf8xoTBDawCG';

export default {
  name: 'zhongjialian',
  inject: ['ui', 'clipboard', 'app'],
  apply(ctx) {
    const code = AntiUI.el('div', {
      class: 'wx-code',
      text: SHORT_LINK,
    });

    async function copy() {
      try {
        await ctx.clipboard.write(SHORT_LINK);
        ctx.ui.toast('已复制，去微信粘贴打开');
        return true;
      } catch (e) {
        ctx.ui.toast((e && e.message) || '复制失败，请手动长按选择');
        return false;
      }
    }

    async function openWeChat() {
      if (!ctx.app || typeof ctx.app.openExternal !== 'function') {
        ctx.ui.toast('当前 App 版本不支持拉起微信，请手动打开微信');
        return;
      }
      try {
        await ctx.app.openExternal('weixin://');
      } catch (e) {
        ctx.ui.toast('没找到微信：请确认已安装，或手动打开微信');
      }
    }

    async function copyAndOpen() {
      if (await copy()) await openWeChat();
    }

    const page = AntiUI.page({
      title: APP_NAME,
      subtitle: '微信小程序快捷入口',
      children: [
        AntiUI.card({
          title: '小程序码',
          desc: '复制后打开微信，粘贴到任意聊天（建议文件传输助手），点蓝色链接即可进入。',
          children: [
            code,
            AntiUI.button('复制小程序码', {
              variant: 'primary',
              block: true,
              onClick: copy,
            }),
            AntiUI.button('复制并打开微信', {
              variant: 'soft',
              block: true,
              onClick: copyAndOpen,
            }),
            AntiUI.button('只打开微信', {
              variant: 'ghost',
              block: true,
              onClick: openWeChat,
            }),
          ],
        }),
        AntiUI.card({
          title: '为什么不能直接跳转',
          desc: '这个链接是微信的 Short Link（#小程序://），微信只允许在微信内打开；外部 App 无法直接拉起。若小程序作者提供 URL Link / URL Scheme，就能做成点一下直达。',
        }),
      ],
    });
    ctx.ui.root.appendChild(page);
  },
};
