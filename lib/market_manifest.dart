/// `ext/<id>/ext.json`：作者给一条拓展写的清单，也是市场校验的唯一依据。
///
/// 校验从严不从严都不好，所以这里的尺度是「宁可投稿时被拦，也不让坏数据进目录」：
/// 字段缺失 / 越界 / 权限名写错 / 网址不是 https 一律报错，错误消息直接给作者看。
library;

/// 敏感接口：**必须**在 `permissions` 里声明，App 安装时会列给用户看。
///
/// * `storage` —— 读写这条拓展自己的键值存储（`plugin.ext.data.<id>.*`）
/// * `network` —— 运行时联网（zip 包默认禁网，见 App 侧的 CSP）
/// * `ai` —— 调用用户的 AI 提供商
/// * `notification` —— 发即时 / 定时本地通知
/// * `secrets` —— 保存 Cookie / Token 这类登录凭据（系统加密存储）
/// * `clipboard` —— 读写剪贴板（读取时运行时再确认）
/// * `login` —— 打开登录页并读取声明域名的 Cookie（打开前运行时再确认）
/// * `background` —— 前台服务保活（常驻通知，开启前运行时再确认）
/// * `files` —— 通过系统文件选择器读写用户选中的文件
/// * `campus_net` —— 访问校内**明文 http** 站点（实验系统 / 报告系统这类内网地址）
/// * `voice` —— 语音输入（系统识别器，录音不落盘）
/// * `camera` —— 调用摄像头：扫码（原生扫一扫页）或拍照（原生相机，压缩后交给拓展）
/// * `timetable` —— 只读当前学期课表快照
/// * `couple` —— 情侣课表配对（上传课表快照并与配对的人互读）
/// * `open` —— 跳转外部应用 / 微信小程序 / 浏览器
const Set<String> kSensitivePermissions = {
  'storage',
  'network',
  'campus_net',
  'ai',
  'notification',
  'secrets',
  'clipboard',
  'login',
  'background',
  'files',
  'voice',
  'camera',
  'timetable',
  'couple',
  'open',
};

/// 基础接口：只跟界面有关（读配色、弹提示、关页面、改自己的卡片），
/// 声明不声明都放行——放进白名单是为了拦住 `stroage` 这种手滑拼错。
const Set<String> kBasicPermissions = {'theme', 'toast', 'close', 'card'};

/// 允许的分类（市场里按它筛选）。
const List<String> kCategories = ['学习', '工具', '生活', '娱乐', '其他'];

/// 卡片的名称 / 简介上限，与 App 侧 `ExtensionItem.nameMaxLength` / `descMaxLength` 对齐。
const int kNameMax = 20;
const int kDescMax = 60;

/// 图标：`line:<name>` 镂空图标、图片网址，或不超过 4 个字的文字 / emoji
/// （与 App 侧 `iconTextMaxLength` 对齐）。
const int kIconTextMax = 4;

/// 可用的镂空图标名：必须与 App 侧 `ExtIcon.lineIcons` 完全一致，否则装了不显示。
/// 官方条目统一用它，避免 emoji 在不同系统上画成彩色实心图案。
const Set<String> kLineIcons = {
  'extension',
  'handyman',
  'grid_view',
  'flag',
  'sports_esports',
  'calculate',
  'menu_book',
  'fitness_center',
  'schedule',
  'payments',
  'school',
  'science',
  'terminal',
  'brush',
  'music_note',
  'photo_camera',
  'place',
  'search',
  'settings',
  'star',
  'favorite',
  'home',
  'work',
  'build',
  'code',
  'cloud',
  'chat',
  'mail',
  'map',
  'book',
  'timer',
  'wallet',
  'receipt_long',
  'event',
  'checklist',
  'insights',
  'translate',
  'qr_code',
  'auto_awesome',
};

/// 单个 zip 的体积上限：超了说明这拓展不是「小功能」，该考虑做成独立 App。
const int kMaxZipBytes = 2 * 1024 * 1024;

final RegExp _idRe = RegExp(r'^[a-z0-9][a-z0-9._-]*$');
final RegExp _versionRe = RegExp(r'^\d+\.\d+\.\d+$');
// minAppVersion 允许带预发布段（如 1.48.3-dev.2），App 侧 compareVersions 支持。
final RegExp _minAppVersionRe = RegExp(
  r'^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$',
);

/// 一条拓展的清单。
class ExtManifest {
  const ExtManifest({
    required this.id,
    required this.name,
    required this.desc,
    required this.author,
    required this.category,
    required this.icon,
    required this.type,
    required this.version,
    required this.url,
    required this.homepage,
    required this.permissions,
    required this.minAppVersion,
    this.runtime = '',
    this.main = '',
  });

  /// 稳定 id：`sit.my-tool` 这种小写点分串，必须与 `ext/<id>/` 目录名一致。
  final String id;
  final String name;
  final String desc;
  final String author;
  final String category;
  final String icon;

  /// `bundle`（自包含 zip）或 `web`（第三方网址）。
  final String type;

  /// bundle 必填；web 可空。
  final String version;

  /// web 必填：https 网址。
  final String url;
  final String homepage;
  final List<String> permissions;

  /// bundle 的运行形态：目前只认 `cordis`。旧目录没有这个字段 = 旧版 html 包。
  final String runtime;

  /// bundle 的 Cordis 入口（`ext.json` 的 `main`，zip 根目录下的相对路径）。
  final String main;

  /// 可空：`x.y.z`，低于它的 App 装不了（市场里显示「需要升级 App」）。
  final String minAppVersion;

  bool get isBundle => type == 'bundle';

  /// 解析并校验。`dirId` 是它所在的目录名，用来挡住「目录名和 id 对不上」。
  static ExtManifest parse(Object? raw, {required String dirId, bool requireArtifactSource = true}) {
    if (raw is! Map) throw const FormatException('ext.json 要是一个 JSON 对象');

    String str(String key, {int? max, bool required = false}) {
      final v = '${raw[key] ?? ''}'.trim();
      if (v.isEmpty) {
        if (required) throw FormatException('缺字段 $key');
        return '';
      }
      if (max != null && v.length > max) {
        throw FormatException('$key 最多 $max 个字（现在 ${v.length}）');
      }
      return v;
    }

    final id = str('id', required: true);
    if (!_idRe.hasMatch(id) || id.length < 3) {
      throw FormatException('id「$id」不合法：小写字母 / 数字开头，后面可跟 . _ -，至少 3 位');
    }
    if (id != dirId) {
      throw FormatException('id「$id」与目录名「$dirId」不一致（目录必须是 ext/$id/）');
    }

    final type = str('type', required: true);
    if (type != 'bundle' && type != 'web') {
      throw FormatException('type 只能是 bundle（自包含 zip）或 web（网址），现在是「$type」');
    }

    final version = str('version');
    if (type == 'bundle') {
      if (!_versionRe.hasMatch(version)) {
        throw FormatException('bundle 拓展的 version 要写成 x.y.z，现在是「$version」');
      }
    } else if (version.isNotEmpty && !_versionRe.hasMatch(version)) {
      throw FormatException('version 要写成 x.y.z，现在是「$version」');
    }

    // 2026-11 起市场只收 Cordis 包：旧 html bundle 不再执行。
    final runtime = str('runtime');
    if (type == 'bundle' && runtime != 'cordis') {
      throw const FormatException('bundle 拓展必须写 "runtime": "cordis"（旧 html 包不再支持）');
    }
    final main = type == 'bundle' && requireArtifactSource ? _safeRelPath(str('main'), 'main') : '';
    if (type == 'bundle' && requireArtifactSource) {
      if (main.isEmpty) throw const FormatException('Cordis 拓展缺少 main（入口 .js）');
      if (!main.endsWith('.js')) throw const FormatException('ext.json 的 main 必须是 .js 文件');
    }

    final url = str('url', max: 300);
    if (type == 'web') {
      final uri = Uri.tryParse(url);
      if (uri == null || uri.host.isEmpty) throw FormatException('web 拓展的 url 不是个网址：$url');
      if (uri.scheme != 'https') throw const FormatException('web 拓展的 url 必须走 https');
    } else if (url.isNotEmpty) {
      throw const FormatException('bundle 拓展不该有 url（内容在 zip 里）');
    }

    final homepage = str('homepage', max: 300);
    if (homepage.isNotEmpty && !homepage.startsWith('https://')) {
      throw const FormatException('homepage 必须走 https');
    }

    final category = str('category', required: true);
    if (!kCategories.contains(category)) {
      throw FormatException('category「$category」不在允许的分类里：${kCategories.join(' / ')}');
    }

    final icon = str('icon', max: 300);
    if (icon.startsWith('line:')) {
      final name = icon.substring(5);
      if (!kLineIcons.contains(name)) {
        throw FormatException('镂空图标名「$name」不认识：只能写 '
            '${kLineIcons.join(' / ')}（前缀是 line:）');
      }
    } else if (icon.isNotEmpty && !icon.startsWith('http') && icon.length > kIconTextMax) {
      throw FormatException('icon 要么是 line:<name> 镂空图标、http(s) 图片网址，'
          '要么不超过 $kIconTextMax 个字');
    }

    final minAppVersion = str('minAppVersion');
    if (minAppVersion.isNotEmpty && !_minAppVersionRe.hasMatch(minAppVersion)) {
      throw FormatException(
        'minAppVersion 要写成 x.y.z 或 x.y.z-dev.N，现在是「$minAppVersion」',
      );
    }

    final rawPerms = raw['permissions'] ?? const [];
    if (rawPerms is! List) throw const FormatException('permissions 要是一个数组');
    final permissions = <String>[];
    for (final p in rawPerms) {
      final name = '$p'.trim();
      if (!kSensitivePermissions.contains(name) && !kBasicPermissions.contains(name)) {
        throw FormatException('权限「$name」不存在：只能写 '
            '${[...kSensitivePermissions, ...kBasicPermissions].join(' / ')}');
      }
      if (!permissions.contains(name)) permissions.add(name);
    }

    return ExtManifest(
      id: id,
      name: str('name', max: kNameMax, required: true),
      desc: str('desc', max: kDescMax, required: true),
      author: str('author', max: 24, required: true),
      category: category,
      icon: icon,
      type: type,
      version: version,
      url: url,
      homepage: homepage,
      permissions: permissions,
      minAppVersion: minAppVersion,
      runtime: runtime,
      main: main,
    );
  }

  static String _safeRelPath(String raw, String field) {
    final s = raw.trim().replaceAll('\\', '/');
    if (s.isEmpty) return '';
    if (s.startsWith('/') || RegExp(r'^[A-Za-z]:').hasMatch(s)) {
      throw FormatException('ext.json 的 $field 必须是相对路径');
    }
    final parts = s.split('/');
    if (parts.contains('..') || parts.contains('.')) {
      throw FormatException('ext.json 的 $field 不能指向目录外');
    }
    return s;
  }

  /// 敏感权限（要列给用户看的那几个）。
  List<String> get sensitivePermissions =>
      [for (final p in permissions) if (kSensitivePermissions.contains(p)) p];
}

/// 权限的中文说明（市场页、安装弹窗、投稿指南共用同一份文案）。
const Map<String, String> kPermissionLabels = {
  'storage': '在本机保存数据（记设置、记历史）',
  'network': '运行时联网',
  'campus_net': '访问校内明文 http 站点（实验系统 / 报告系统这类内网地址）',
  'ai': '调用 AI 对话（用你配置的模型与 API Key，可能产生费用）',
  'notification': '给你发通知（可定时提醒，App 没打开也能收到）',
  'secrets': '保存登录凭据 / Cookie（系统加密存储，按拓展隔离）',
  'clipboard': '读写剪贴板（读取时会再弹一次确认）',
  'login': '打开登录页并读取你声明域名的 Cookie（打开前会再弹一次确认）',
  'background': '在后台保持运行（显示常驻通知，开启前会再弹一次确认）',
  'files': '读取 / 保存你选中的文件（只通过系统文件选择器，不会扫描本机文件）',
  'voice': '语音输入（点麦克风时录音识别，结果只填进输入框，录音不保存）',
  'camera': '调用摄像头（打开扫一扫页识码，或拍一张照片交给拓展）',
  'timetable': '读取你的课表（当前学期课程名、时间、地点、老师；不含成绩与学籍）',
  'couple': '情侣课表配对（在同一 Wi-Fi / 热点下把课表直接传给对方，不经过服务器）',
  'open': '跳转到其他应用或网页（微信小程序 / 支付宝 / 浏览器等）',
  'theme': '读取 App 配色（只读）',
  'toast': '弹一条 App 风格的提示',
  'close': '关闭自己的页面',
  'card': '改自己在列表里那张卡片的名字 / 简介 / 图标',
};
