# 扫描件（sit.doc-scan）

拍照或相册选图 → 自动找纸张四角 → 透视校正 → 滤镜（原图 / 增强并锐化 / 智能高清 / 增亮 /
去阴影 / 黑白 / 省墨 / 灰度 / 去彩笔）→ 旋转 / 页面排序 → 去彩色笔迹（取色）→ 多页导出
PDF 或 JPG。全部处理在 WebView 的 Canvas2D + 纯 JS 里完成：**不联网、不引第三方库、
不用 WASM**，也没有任何资源外链。

1.3.0 起界面仿照 CamScanner（扫描全能王）的扫描编辑流程重写：编辑器底部工具条分
「裁剪 / 滤镜 / 旋转 / 页面」；裁剪看原图 + 四角手柄，可拖动、「自动切边」「全图」「用取景框」；
滤镜是横向缩略条（原图 / 增强并锐化 / 智能高清 / 增亮 / 去阴影 / 黑白 / 省墨 / 灰度 / 去彩笔），
带「应用到所有页」；旋转支持左 / 右 90°；页面面板可上移、下移、旋转、删除与切换页面。

## 来源与许可

本拓展是原创实现（AntiSIT 维护），随包无第三方代码。下面的项目只被用来**参考算法思路与参数
区间**，没有复制它们的源码；其中 GPL 项目（unpaper、OpenNoteScanner）仅阅读设计，未搬运代码。

| 项目 | 许可 | 参考了什么 |
|---|---|---|
| [jscanify](https://github.com/ColonelParrot/jscanify) | MIT | 文档扫描的整条流水线（四角 → 单应 → 增强）；它依赖 opencv.js（wasm），这里只照搬流程 |
| [unpaper](https://github.com/openpaperwork/unpaper) | GPL-2.0 | 后处理思路（去阴影 / 二值化 / 去噪） |
| [page_dewarp](https://github.com/mzucker/page_dewarp) | MIT | 边线拟合与纸角补回 |
| [Doxa](https://github.com/brandonmpetty/Doxa) | CC0 | 局部阈值算法对照，Sauvola 的窗口 / k 取值依据 |
| [jsfeat](https://github.com/inspirit/jsfeat) | MIT | 纯 JS 的 Sobel / 积分图 / 单应求解写法 |
| [image-js](https://github.com/image-js/image-js) | MIT | 连通域标记与凸包实现细节 |
| [glfx.js](https://github.com/evanw/glfx.js) | MIT | 光照归一化（大半径模糊后除法）的参数手感 |
| [OpenNoteScanner](https://github.com/ctodobom/OpenNoteScanner) | GPL-3.0 | 移动端拍文档的交互（四角拖动、滤镜档位） |
| [opencv](https://github.com/opencv/opencv) | Apache-2.0 | 算法定义与参数区间；opencv.js 是 wasm，不引 |
| [jpeg-js](https://github.com/eugeneware/jpeg-js) | BSD-2 | JPEG 嵌进 PDF（DCTDecode）的字节结构 |
| [pdf-lib](https://github.com/Hopding/pdf-lib) · [jsPDF](https://github.com/parallax/jsPDF) | MIT | PDF 结构（xref 20 字节一条、MediaBox）；两库解包后 19MB/30MB，单文件拓展不划算，于是手写 |

界面与滤镜体系的**功能划分、命名**参考了 CamScanner（扫描全能王）Windows 版 2.1.2 的公开安装包
（解包看到其滤镜档位与自动切边 / 旋转 / 页面排序 / 应用到所有页等交互）。该软件是专有软件，
本项目**没有使用它的任何代码、图标或图片资源**，下列滤镜与界面代码全部为本项目原创实现。

水印 / 手写去除的开源项目（IOPaint 这类）基本都要深度学习权重，WebView 里没有 wasm 与
模型，用不了——所以这里只做**按颜色**的彩色笔迹 / 彩色水印，界面文案也据此据实描述。

## 权限

* `files`：导出 PDF / JPG 走系统「保存到」；
* `camera`：拉起系统相机拍一张（照片不落盘、不进相册，回传后立即删除）；
* `storage`：记住上次用的滤镜与「应用到所有页」开关。

## 能力边界

* 只认**彩色**的笔迹与水印；黑、灰笔迹和灰度水印与印刷体无法区分，只能靠「提亮纸面」或「黑白」弱化。
* 「智能高清」没有云端模型或深度学习权重，是「去阴影 + 提亮 + 增强 + 锐化」的本地合成档；
  「省墨」是阈值更低的二值化（笔画更细、打印更省墨）；「灰度」是 Rec.601 亮度转灰。
  CamScanner 的「去除手写」需要模型，这里不提供；「去彩笔」只按颜色去彩色笔迹。
* 纸角被阴影完全糊掉且四条边也没有共线信息时，自动识别会退回整幅，需要手动拖四角。
* 单文件 8MB 上限来自宿主 `files.save`：多页 PDF 会先降质、再降分辨率，仍超限就提示删页。
* 需要 App ≥ 1.48.6-dev.3（`ctx.camera.capture` 是这一版新增的拍照接口）。
* 1.1.0 起优先走 `ctx.camera.scan`：App 自己画 Camera2 预览 + 取景框，拍完把框在照片里的
  位置一起带回来当裁边先验（合成长图实测角点误差 159px → 6.6px）。**取景框需要 App ≥
  1.48.6-dev.4**；更早的版本自动退回系统相机，界面引导语也会换成「拍一张会自动识别边缘」。
* 1.2.0 起取景框是**四角自由拖动**（镜头跟随手机方向、点按对焦），App 回传的是四边形 `quad`；
  检测用 800/1600 双尺度交叉验证 + 四边形 IoU 判定，失败时直接采用这个四边形。**自由框选与
  四角先验需要 App ≥ 1.48.6-dev.5**；1.48.6-dev.4 及更早只给外接矩形 `frame`，拓展会自动降级。
* 1.2.0 的旧偏好（原色 / 增强 / 黑白 / 去彩笔）在 1.3.0 里都能继续读；旧「原色」显示为「原图」，
  旧「增强」对应「增强并锐化」，「去彩笔」保留为滤镜条最后一档。
