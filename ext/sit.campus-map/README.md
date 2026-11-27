# sit.campus-map / sit.portal

两条都是 **web 型**条目（`type: "web"`）：市场里只登记一个 https 网址，装了之后
App 用内置浏览器打开那个站点，内容由站点自己控制，不需要发版、也没有 zip 产物。

它们**不是**这个仓库里的代码，`ext/<id>/` 只有一份 `ext.json`，`dist/<id>/` 为空
（`pack` 会顺手清掉残留目录）。

## 站点

| id | 站点 | 说明 |
|---|---|---|
| `sit.campus-map` | https://www.sitmc.club/pixelsit/ | SITMC 社区的像素风校园地图（找楼 / 找路 / 周边） |
| `sit.portal` | https://portal.sit.edu.cn/ | 学校融合门户（服务大厅），**需要校内网或校园 VPN** |

两条都声明了 `network`：web 型的页面本身由站点提供，不声明的话 App 注入的 CSP
会让页面加载不出资源。

## 版本

改了 `url` 或文案就把 `version` 升一档（`1.0.0` → `1.0.1`）。市场按版本判断有没有更新，
版本不变用户就看不到改动。
