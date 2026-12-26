'use strict';

const Ecs = require('@alicloud/ecs20140526');
const AliDns = require('@alicloud/alidns20150109');
const Bss = require('@alicloud/bssopenapi20171214');
const Cdn = require('@alicloud/cdn20180510');
const Cms = require('@alicloud/cms20190101');
const Domain = require('@alicloud/domain20180129');
const Dysmsapi = require('@alicloud/dysmsapi20170525');
const ActionTrail = require('@alicloud/actiontrail20200706');
const Swas = require('@alicloud/swas-open20200601');
const Esa = require('@alicloud/esa20240910');
const OSS = require('ali-oss');
const Log = require('ee-core/log');
const https = require('https');
const zlib = require('zlib');
const { X509Certificate, createPrivateKey, randomBytes } = require('crypto');
const { pub } = require('../class/public.js');
const { serverTrafficKey, trafficRange, trafficMonthRange, summarizeTrafficMonths, aggregateTraffic, combineTraffic } = require('./server-traffic.js');
const { normalizeTrendRange, buildTrend } = require('./server-traffic-trend');
const { protocolRules, protocolState, ownedRules } = require('./aliyun-esa-protocol');

const SUMMARY_TTL = 5 * 60;
const OSS_TRAFFIC_TTL = 5 * 60;
const TRAFFIC_ANALYTICS_TTL = 5 * 60;
const ESA_URL_RANKING_LIVE_TTL = 10 * 60;
const ESA_URL_RANKING_HISTORY_TTL = 30 * 60;
const ESA_URL_CACHE_RETENTION = 7 * 24 * 60 * 60;
const ESA_URL_CACHE_DEFAULT_MB = 100;
const ESA_URL_CACHE_MIN_MB = 20;
const ESA_URL_CACHE_MAX_MB = 2048;
const ESA_LOG_DOWNLOAD_CONCURRENCY = 2;
const ESA_LOG_MAX_FILES = 500;
const ESA_LOG_MAX_COMPRESSED_BYTES = 64 * 1024 * 1024;
const ESA_LOG_MAX_FILE_BYTES = 8 * 1024 * 1024;
const ESA_LOG_MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const ESA_ANALYTICS_MIN_INTERVAL = 1200;
const ESA_ANALYTICS_RETRY_COUNT = 1;
const REGION_TTL = 24 * 60 * 60;
const SUMMARY_CONCURRENCY = 12;
const MAX_ACCOUNT_REQUEST_CONCURRENCY = 8;
const SUMMARY_REGION_CONCURRENCY = 6;
const EMPTY_REGION_TTL = 15 * 60;
const SERVER_DISCOVERY_CONCURRENCY = 32;
const MAX_REGION_CONCURRENCY = 3;
const SERVER_REGION_CONCURRENCY = 6;
const READ_RETRY_COUNT = 2;
const RECORD_SEARCH_TTL = 60;
const SWAS_BOOTSTRAP_REGION = 'cn-hangzhou';

const listCache = new Map();
const regionCache = new Map();
const regionRequests = new Map();
const ossBucketRequests = new Map();
const registeredDomainRequests = new Map();
const ossObjectRequests = new Map();
const resourceRegionCache = new Map();
const summaryRequests = new Map();
const serverListRequests = new Map();
const esaUrlRankingRequests = new Map();
const esaTrafficRequests = new Map();
const esaCapabilityRequests = new Map();
const recordSearchRequests = new Map();
const esaProtocolChanges = new Set();
const serverTrafficCache = new Map();
const serverTrafficRequests = new Map();
const serverTrafficProfiles = new Map();
const runServerTrafficTask = createLimiter(6);
const runSummaryTask = createLimiter(SUMMARY_CONCURRENCY);
const runServerDiscoveryTask = createLimiter(SERVER_DISCOVERY_CONCURRENCY);
const requestNextAt = new Map();
const runEsaLogDownload = createLimiter(ESA_LOG_DOWNLOAD_CONCURRENCY);
const runEsaAnalyticsTask = { time_series: createLimiter(1), top: createLimiter(1) };
const esaAnalyticsNextRequestAt = { time_series: 0, top: 0 };

// 阿里云 ESA 2024-09-10 Create/Update/Delete/Get/ListRecord 官方错误码。
// 使用精确错误码翻译，避免用英文关键字猜测导致提示不准确；详情和 RequestId 仍会保留供排查。
const ESA_RECORD_ERROR_MESSAGES = {
  'Certificate.Duplicated': '该证书已上传到当前 ESA 站点，无需重复上传',
  'InvalidCertificate.NotFound': '指定的 ESA 证书不存在或已被删除',
  'InvalidSSLPub': '证书内容格式不正确，请重新签发后再试',
  'InvalidSSLPri': '证书私钥格式不正确，请重新签发后再试',
  'CertificateDomainNotMatchSite': '证书域名与当前 ESA 站点不匹配',
  'CertificateNotMatchPrivateKey': '证书与私钥不匹配，请重新签发后再试',
  'CertQuotaCheckFailed': '当前 ESA 站点的证书数量已达到上限',
  'QuotaCheckFailed.Function': '当前 ESA 套餐不支持本次查询的功能、指标或时间范围，请检查站点套餐及查询条件',
  'Instance.NotOnline': '当前 ESA 套餐已欠费或未上线，请续费后重试',
  'InternalException': 'ESA 服务调用失败，请稍后重试；持续失败时请联系阿里云技术支持',
  'InvalidParameter.CnameSiteRecordNoProxied': '当前站点使用 CNAME 接入，解析记录必须开启代理加速',
  'InvalidParameter.CnameSiteRecordUnsupport': '当前站点使用 CNAME 接入，仅支持 A/AAAA 和 CNAME 记录',
  'InvalidParameter.InvalidBiz': '业务场景为空或不正确，请重新选择后重试',
  'InvalidParameter.InvalidDSRecordName': '请先添加或导入同名 NS 记录，再添加 DS 记录',
  'InvalidParameter.InvalidHostPolicy': '回源 Host 参数不正确，请检查后重试',
  'InvalidParameter.InvalidRecordName': '主机记录格式不正确，请按域名格式检查后重试',
  'InvalidParameter.InvalidRecordNameSuffix': '主机记录格式不正确：除根域名记录外，主机记录必须以当前 ESA 站点域名结尾',
  'InvalidParameter.PrivateIpAsSourceUnsupported': '记录值不能使用内网 IP，请更换为可访问的公网地址',
  'InvalidParameter.RecordCommentExceedLimit': '解析记录备注不能超过 50 个字符',
  'InvalidParameter.RecordData': '解析记录内容不正确，请检查记录类型和值',
  'InvalidParameter.RecordNameExceedLimit': '主机记录名称不能超过 200 个字符',
  'InvalidParameter.SourceIpInBlacklist': '记录值中的 IP 不受支持或已被限制，请更换后重试',
  'NoPermission': '当前 AccessKey 无权操作 ESA 解析记录，请授予 AliyunESAFullAccess 或对应的自定义权限',
  'QuotaExceed.RecordCount': '解析记录数量已达到套餐上限，请删除部分记录或升级套餐后重试',
  'QuotaExceed.WildCardRecord': '泛域名解析记录数量已达到套餐上限，请删除部分泛域名记录或升级额度后重试',
  'Record.AorAAAARecordValueContainInvalidIP': 'A/AAAA 记录值包含无效 IP，请检查后重试',
  'Record.AorAAAARecordValueIPExceedLimit': 'A/AAAA 记录值数量超限：一个主机记录最多支持 8 个 IPv4 和 4 个 IPv6 地址',
  'Record.CAARecordFlagExceedLimit': 'CAA 记录的 Flag 参数超出允许范围',
  'Record.CAARecordTagExceedLimit': 'CAA 记录的 Tag 仅支持 issue、issuewild 或 iodef',
  'Record.CERTRecordAlgorithmExceedLimit': 'CERT 记录的 Algorithm 参数超出允许范围',
  'Record.CERTRecordKeyTagExceedLimit': 'CERT 记录的 KeyTag 参数超出允许范围',
  'Record.CERTRecordTypeExceedLimit': 'CERT 记录的 Type 参数超出允许范围',
  'Record.CNameRecordValueCannotEqualExistedIPASource': '该 CNAME 记录值已被四层应用用作源站，请调整后重试',
  'Record.CNameRecordValueCannotEqualExistedPoolSource': '该 CNAME 记录值已被源地址池用作源站，请调整后重试',
  'Record.CNameRecordValueCannotEqualExistedRecordSource': '该 CNAME 记录值已被其他解析记录用作源站，请调整后重试',
  'Record.CNameRecordValueCannotEqualHostRecord': 'CNAME 记录值不能与主机记录相同，请调整后重试',
  'Record.CNameRecordValueCannotEqualOtherExistedIPARecord': 'CNAME 记录值不能与已有四层代理记录名称相同',
  'Record.CNameRecordValueCannotEqualOtherExistedRecord': 'CNAME 记录值不能与已有 CNAME 记录名称相同',
  'Record.CNameRecordValueExceedLimit': 'CNAME 记录值不能超过 253 个字符',
  'Record.CNameRecordValueInvalidDomainUnderline': 'CNAME 记录值格式不正确：仅 DNS 模式下可以使用规定位置的下划线',
  'Record.CNameRecordValueInvalidRecordDomain': 'CNAME 记录值格式不正确：开启代理时请使用合法域名，不能包含下划线',
  'Record.Conflict': '当前解析记录与已有记录冲突，请检查主机记录、类型和值',
  'Record.EmptyRecordValue': '解析记录值不能为空',
  'Record.InvalidCertEncodeWithCERTRecord': 'CERT 记录的证书值不是有效的 Base64 编码',
  'Record.InvalidFingerprintWithSSHFPRecord': 'SSHFP 记录的指纹不是有效的十六进制编码',
  'Record.InvalidHTTPURLValueWithCAARecordTag': 'CAA 记录的 iodef 值必须是合法的 HTTP 或 HTTPS 地址',
  'Record.InvalidIodefDataWithCAARecordTag': 'CAA 记录的 iodef 值格式不正确，请填写合法邮箱或 URL',
  'Record.InvalidIssueDataWithCAARecordTag': 'CAA 记录的 issue/issuewild 值必须是合法域名，可使用分号分隔参数',
  'Record.InvalidMailAddressWithCAARecordTag': 'CAA 记录的 mailto: 后必须填写合法邮箱地址',
  'Record.InvalidSmimeaEncodeWithSMIMEARecord': 'SMIMEA 记录的证书值不是有效的 Base64 编码',
  'Record.InvalidTslaEncodeWithTSLARecord': 'TLSA 记录的证书值不是有效的十六进制编码',
  'Record.InvalidURLWithURIRecord': 'URI 记录值必须是合法的 URL 地址',
  'Record.NoRecordNameConflictWithNSRecord': '该主机记录名称与已有 NS 记录冲突',
  'Record.NoResource': 'ESA 无法为该解析记录分配资源，请稍后重试或提交阿里云工单',
  'Record.NotFound': '该 ESA 解析记录不存在或已被删除，请刷新列表后重试',
  'Record.NSRecordCannotEqualSiteName': 'NS 记录不能与 ESA 站点域名完全相同',
  'Record.OSSSourceInvalidAuthType': 'OSS 源站鉴权类型不受支持',
  'Record.ParseJSONRecordValueFailed': '解析记录值中的 JSON 格式不正确，请检查后重试',
  'Record.PoolSourceNotExistPool': '选择的源地址池不存在，请刷新后重新选择',
  'Record.ProtectedAsCustomHostnameSource': '该记录正被自定义主机名用作源站，移除相关引用后才能删除',
  'Record.ProxiedAsCustomHostnameSource': '该记录正被自定义主机名用作源站，移除相关引用后才能关闭代理',
  'Record.RecordMatchingTypeExceedLimit': '记录的 MatchingType 参数超出允许范围',
  'Record.RecordNameConflictForSpecifiedRecordType': '同一主机记录不能同时存在 A/AAAA 与 CNAME 记录',
  'Record.RecordNameConflictWithIPAName': '主机记录名称与已有四层代理记录重名',
  'Record.RecordNameConflictWithLBName': '主机记录名称与已有负载均衡记录重名',
  'Record.RecordNameConflictWithNSRecord': 'NS 记录名称不能与其他类型的解析记录重名',
  'Record.RecordNameConflictWithPoolName': '主机记录名称与已有源地址池重名',
  'Record.RecordNameConflictWithSameRecordType': '已存在主机记录、类型和值均相同的解析记录',
  'Record.RecordNameInBlacklist': '该主机记录名称已被限制，无法添加',
  'Record.RecordPriorityExceedLimit': '解析记录优先级超出允许范围',
  'Record.RecordSelectorExceedLimit': '记录的 Selector 参数超出允许范围',
  'Record.RecordUsageExceedLimit': '记录的 Usage 参数超出允许范围',
  'Record.RecordValueContainSourceInBlacklist': '解析记录值包含受限源站地址，请更换后重试或提交阿里云工单',
  'Record.RecordWeightExceedLimit': '解析记录权重超出允许范围',
  'Record.Reserved': '该解析记录正在执行其他操作，请稍后重试',
  'Record.S3SourceInvalidAuthRegion': 'S3 源站所在地域不受支持',
  'Record.S3SourceInvalidAuthType': 'S3 源站鉴权类型不受支持',
  'Record.S3SourceInvalidAuthVersion': 'S3 源站签名算法版本不受支持',
  'Record.ServiceBusy': '该解析记录正在配置中，请稍后重试',
  'Record.SourceAccessKeyExceedLimit': '源站 AccessKey 长度超出允许范围',
  'Record.SourceEmptyAK': '源站 AccessKey 不能为空',
  'Record.SourceEmptyAuthConf': '源站鉴权信息不能为空',
  'Record.SourceEmptySecretKey': '源站 SecretKey 不能为空',
  'Record.SourceSecretKeyExceedLimit': '源站 SecretKey 长度超出允许范围',
  'Record.SRVRecordInvalidRecordName': 'SRV 主机记录格式不正确，请使用“_服务._协议.域名”格式',
  'Record.SRVRecordPortExceedLimit': 'SRV 记录端口超出允许范围',
  'Record.SSHFPRecordAlgorithmExceedLimit': 'SSHFP 记录的 Algorithm 参数超出允许范围',
  'Record.TTLExceedLimit': 'TTL 超出允许范围，请填写 1 或 30–86400 之间的整数',
  'Record.TXTRecordValueExceedLimit': 'TXT 记录值不能超过 450 个字符',
  'Record.TypeExceedLimitWithSSHFPRecord': 'SSHFP 记录的 Type 参数超出允许范围',
  'Record.UnmatchedRecordNameContainDoubleConsecutiveDot': '主机记录不能包含连续的点号',
  'Record.UnmatchedRecordNameForbidStarSev': 'SRV 主机记录不能使用通配符',
  'Record.UnmatchedRecordNameInvalidATChar': '@ 只能单独表示根域名，不能与其他字符组合使用',
  'Record.UnmatchedRecordNameInvalidNamePrefixSuffix': '主机记录不能以点号或中划线开头、结尾',
  'Record.UnmatchedRecordNameInvalidStartSymbol': '通配符 * 只能位于主机记录开头，且后面必须紧跟点号',
  'Record.UnmatchedRecordNameInvalidUnderLine': '主机记录中的下划线位置不合法；仅部分记录类型在 DNS 模式下支持以下划线开头',
  'Record.UnmatchedRecordNameOnlyContainSymbol': '主机记录不能只包含符号，请至少加入一个字母或数字',
  'Record.UnmatchedRecordNameOnlyRangeChars': '主机记录包含非法字符，仅支持字母、数字、中划线、下划线、点号、通配符和 @',
  'Record.UnmatchedRecordNameSeperateStringTooLarge': '主机记录中由点号分隔的每一段不能超过 63 个字符',
  'Record.UnsupportedSourceType': '当前源站类型不受支持',
  'Record.UnsupportedType': '当前解析记录类型不受支持',
  'Record.ValidProxiedForSpecifedRecordType': '只有 A/AAAA 和 CNAME 记录支持开启代理加速',
  'Record.WildcardConflictForSpecifiedRecordType': 'A/AAAA、CNAME 记录不能同时存在 all 与星号通配符记录',
  'SameNameRecordExceedLimit': '同名解析记录数量已达到上限，请删除部分记录后重试',
  'ServiceInvokeFailed': 'ESA 服务调用失败，请稍后重试；持续失败时请联系阿里云技术支持',
  'Site.ServiceBusy': '当前 ESA 站点正在配置中，请稍后重试',
  'SourceCircleExist': '主机记录与源站形成回环，请修改主机记录或源站地址后重试',
};

const OSS_ERROR_MESSAGES = {
  AccessDenied: '当前 AccessKey 无权访问 OSS，请检查 RAM 权限',
  UserDisable: 'OSS 未开通或已停用，请检查开通、欠费及账号状态；如仍无法恢复，请携带 RequestId 联系阿里云技术支持',
  NoSuchBucket: '指定的 OSS Bucket 不存在或已被删除',
  NoSuchKey: '指定的 OSS 对象不存在或已被删除',
  BucketAlreadyExists: 'Bucket 名称已被占用，请更换名称',
  BucketAlreadyOwnedByYou: '当前账号已经拥有该 Bucket',
  BucketNotEmpty: 'Bucket 不为空，请先删除其中的对象后再删除 Bucket',
  InvalidBucketName: 'Bucket 名称不正确，请使用 3–63 位小写字母、数字或中划线',
  TooManyBuckets: 'OSS Bucket 数量已达到账号上限',
};

const COMMON_ERROR_MESSAGES = {
  InvalidAccessKeyId: 'AccessKey ID 无效，请检查后重试',
  'InvalidAccessKeyId.NotFound': 'AccessKey ID 不存在或已被删除',
  InvalidAccessKeySecret: 'AccessKey Secret 不正确，请检查后重试',
  SignatureDoesNotMatch: 'AccessKey Secret 不正确，或请求签名校验失败',
  MissingAccessKeyId: '请先配置 AccessKey ID',
  AccessDenied: '当前 AccessKey 没有访问该功能的 RAM 权限',
  AccessForbidden: '当前 AccessKey 没有访问该功能的 RAM 权限',
  Forbidden: '当前 AccessKey 没有访问该功能的 RAM 权限',
  NoPermission: '当前 AccessKey 没有访问该功能的 RAM 权限',
  PermissionDenied: '当前 AccessKey 没有访问该功能的 RAM 权限',
  Unauthorized: '当前 AccessKey 未通过授权校验',
  ServiceNotOpen: '当前账号尚未开通该服务',
  ServiceNotOpened: '当前账号尚未开通该服务',
  ServiceNotActivated: '当前账号尚未开通该服务',
  ProductNotActivated: '当前账号尚未开通该产品',
  UserDisable: '当前账号的该服务已被停用，请检查欠费和服务状态',
  AccountDisabled: '当前阿里云账号已被停用，请检查账号状态',
  Overdue: '当前阿里云账号可能已欠费，请先检查账户余额',
  Arrearage: '当前阿里云账号可能已欠费，请先检查账户余额',
  QuotaExceeded: '当前资源或操作数量已达到账号配额',
  QuotaExceed: '当前资源或操作数量已达到账号配额',
  Throttling: '阿里云接口请求过于频繁，请稍后重试',
  'Throttling.User': '当前账号的接口请求过于频繁，请稍后重试',
  RequestLimitExceeded: '阿里云接口请求过于频繁，请稍后重试',
  TooManyRequests: '阿里云接口请求过于频繁，请稍后重试',
  RequestTimeout: '连接阿里云接口超时，请稍后重试',
  ServiceUnavailable: '阿里云服务暂时不可用，请稍后重试',
  InternalError: '阿里云服务内部异常，请稍后重试',
  InternalException: '阿里云服务内部异常，请稍后重试',
};

// 各产品常见业务错误。保留阿里云错误码和原始详情，便于定位未覆盖的新错误。
const SERVICE_ERROR_MESSAGES = {
  balance: {
    InsufficientBalance: '阿里云账号余额不足，无法完成本次查询，请检查账户欠费状态',
    Forbidden: '当前 AccessKey 无权查询账号余额，请授予 BSS 余额查询权限',
    'Forbidden.Action': '当前 AccessKey 无权查询账号余额，请授予 BSS 余额查询权限',
  },
  server: {
    'InvalidInstanceId.NotFound': '指定服务器实例不存在，或当前地域/账号无权访问',
    'InvalidRegionId.NotFound': '服务器地域不存在或当前账号暂不支持该地域',
    'Forbidden.Instance': '当前 AccessKey 无权查询服务器实例，请检查 ECS/轻量服务器权限',
    'Forbidden.Action': '当前 AccessKey 无权查询服务器列表，请检查 ECS/轻量服务器权限',
    ForbiddenOperation: '当前 AccessKey 无权执行该服务器操作，请检查 RAM 权限',
    IncorrectInstanceStatus: '服务器当前状态不支持此操作，请稍后刷新状态',
    InsufficientBalance: '阿里云账号余额不足，服务器相关功能可能受限',
  },
  domain: {
    InvalidDomainName: '域名格式不正确，请检查域名后重试',
    'InvalidDomainName.NotFound': '指定域名不存在，或当前账号无权访问',
    DomainNotFound: '指定域名不存在，或当前账号无权访问',
    'Forbidden.Action': '当前 AccessKey 无权查询域名，请检查阿里云域名或 DNS 权限',
    QuotaExceeded: '域名查询或操作已达到账号配额，请稍后重试或联系阿里云支持',
    DomainNotBelongToUser: '该域名不属于当前账号，无法管理其解析',
    DomainRecordNotBelongToUser: '该解析记录不属于当前账号，请刷新列表后重试',
    DomainRecordDuplicate: '已存在相同的解析记录，无需重复添加',
    DomainRecordLocked: '该解析记录已被锁定，暂时无法修改或删除',
    InvalidRR: '主机记录格式不正确，请检查后重试',
    InvalidValue: '解析记录值格式不正确，请检查后重试',
    InvalidTTL: 'TTL 超出当前 DNS 套餐允许的范围',
    RecordForbidden: '该解析记录当前不允许操作，请检查域名状态',
    DomainForbidden: '该域名已被暂停解析，请先在阿里云控制台处理',
  },
  esa: {
    'InvalidSite.NotFound': '指定 ESA 站点不存在，或当前账号无权访问',
    SiteNotFound: '指定 ESA 站点不存在，或当前账号无权访问',
    'Forbidden.Action': '当前 AccessKey 无权访问 ESA，请授予对应的 ESA 权限',
    ServiceNotFound: '当前账号尚未开通 ESA 服务',
    UserDisable: '当前阿里云账号的 ESA 服务已被停用，请检查账号欠费和服务状态',
  },
  cdn: {
    CdnServiceNotFound: '当前账号尚未开通 CDN 服务',
    'InvalidDomain.NotFound': '指定 CDN 域名不存在，或不属于当前账号',
    InvalidDomain: 'CDN 域名格式不正确，请检查域名后重试',
    DomainNotFound: '指定 CDN 域名不存在，或不属于当前账号',
    DomainStatusInvalid: 'CDN 域名当前状态不支持此操作，请刷新后重试',
    QuotaExceeded: 'CDN 资源数量已达到账号配额，请升级套餐或删除无用资源',
    InsufficientBalance: '阿里云账号余额不足，CDN 当前操作无法完成，请先处理欠费',
    'Forbidden.Action': '当前 AccessKey 无权操作 CDN，请检查 RAM 权限',
    UserDisable: '当前阿里云账号的 CDN 服务已被停用，请检查账号欠费和 CDN 服务状态',
    'InvalidDomain.AlreadyExist': '该域名已接入 CDN，无需重复添加',
    'InvalidDomain.Offline': '该 CDN 域名已停用，请先启用后再操作',
    DomainOverLimit: 'CDN 域名数量已达到账号上限',
    InvalidSources: 'CDN 源站配置不正确，请检查源站地址和端口',
  },
  sms: {
    'Forbidden.Action': '当前 AccessKey 无权查询短信服务，请授予短信服务只读权限',
    'isv.SMS_SERVICE_NOT_OPEN': '当前账号尚未开通短信服务',
    'isv.ACCOUNT_NOT_EXISTS': '当前阿里云账号未开通或无法访问短信服务',
    'isv.INVALID_PARAMETERS': '短信查询参数不正确，请检查后重试',
    'isv.BUSINESS_LIMIT_CONTROL': '短信服务查询过于频繁，请稍后重试',
  },
  oss: OSS_ERROR_MESSAGES,
};

const DEFAULT_RESOURCE_STATUS = {
  balance: 'unknown',
  server: 'unknown',
  domain: 'unknown',
  esa: 'unknown',
  cdn: 'unknown',
  oss: 'unknown',
};

const SERVICE_NAMES = {
  balance: '账号余额',
  server: '服务器',
  domain: '域名解析',
  esa: 'ESA',
  cdn: 'CDN',
  sms: '短信服务',
  oss: 'OSS',
};

function parseResourceStatus(value) {
  try {
    const parsed = JSON.parse(String(value || '{}'));
    return { ...DEFAULT_RESOURCE_STATUS, ...(parsed && typeof parsed === 'object' ? parsed : {}) };
  } catch (_error) {
    return { ...DEFAULT_RESOURCE_STATUS };
  }
}

class AliyunServiceError extends Error {
  constructor(message, code = 'AliyunError', requestId = '', detail = '') {
    super(message);
    this.name = 'AliyunServiceError';
    this.code = code;
    this.requestId = requestId;
    this.detail = detail;
    this.status = getResourceStatus(code, message);
  }
}

function sanitizeErrorDetail(value) {
  return String(value || '')
    .replace(/(AccessKeyId|AccessKeySecret|SecurityToken|Signature|Password|Secret)([=:\s]+)([^\s,&}]+)/gi, '$1$2***')
    .slice(0, 2000);
}

function getBody(response) {
  return response && response.body ? response.body : {};
}

function getRequestId(error) {
  return error && (error.requestId || (error.data && error.data.RequestId) || (error.data && error.data.requestId)) || '';
}

function getErrorCode(error, sourceMessage) {
  const dataCode = error && error.data && (error.data.Code || error.data.code);
  const messageCode = String(sourceMessage || '').match(/^([A-Za-z][A-Za-z0-9._-]+):\s*code\b/i);
  return String(error && error.code || dataCode || (messageCode && messageCode[1]) || error && error.name || 'AliyunError');
}

function getResourceStatus(code, sourceMessage = '') {
  const lower = `${code || ''} ${sourceMessage || ''}`.toLowerCase();
  if (/invalidaccesskey|invalid.*secret|signaturedoesnotmatch|signature.*invalid/.test(lower)) return 'invalid_credentials';
  if (/not.?opened|not.?open|not.?activated|service.*not.?found|servicenotfound|productnotfound|does not open|not enabled/.test(lower)) return 'not_opened';
  if (/userdisable|user.?disabled|account.?disabled|service.?disable|product.?disable|disabled/.test(lower)) return 'disabled';
  if (/overdue|arrearage|insufficientbalance|insufficient.?balance|balance.*insufficient|欠费/.test(lower)) return 'overdue';
  if (/accessdenied|accessforbidden|forbidden|unauthorized|nopermission|no permission|permissiondenied|无权|权限/.test(lower)) return 'permission_denied';
  if (String(code) === '429' || /throttl|flow control|rate.?limit|requestlimitexceeded|too.?many.?requests|slowdown|qps.?limit/.test(lower)) return 'rate_limited';
  if (/quotaexceed|quota.*exceed|overlimit|too.?many|配额|上限/.test(lower)) return 'quota_exceeded';
  if (/timeout|timed out/.test(lower)) return 'timeout';
  if (/network|enotfound|econn|eai_again/.test(lower)) return 'network';
  if (/serviceunavailable|internalerror|internalexception|serviceinvokefailed|service.?busy/.test(lower)) return 'unavailable';
  return 'error';
}

function getServiceErrorMessage(service, code, fallback) {
  const serviceMessages = SERVICE_ERROR_MESSAGES[service] || {};
  if (serviceMessages[code]) return serviceMessages[code];
  if (COMMON_ERROR_MESSAGES[code]) {
    return getStatusErrorMessage(service, getResourceStatus(code, COMMON_ERROR_MESSAGES[code])) || COMMON_ERROR_MESSAGES[code];
  }
  const baseCode = String(code || '').split('.')[0];
  if (serviceMessages[baseCode]) return serviceMessages[baseCode];
  if (COMMON_ERROR_MESSAGES[baseCode]) {
    return getStatusErrorMessage(service, getResourceStatus(code, COMMON_ERROR_MESSAGES[baseCode])) || COMMON_ERROR_MESSAGES[baseCode];
  }
  return fallback;
}

function getStatusErrorMessage(service, status) {
  const name = SERVICE_NAMES[service] || '当前功能';
  if (status === 'not_opened') return `当前账号尚未开通${name}服务`;
  if (status === 'disabled') return `当前账号的${name}服务已被停用，请检查账号欠费和服务状态`;
  if (status === 'overdue') return `当前账号可能已欠费，${name}服务暂不可用，请先检查账户余额和服务状态`;
  if (status === 'permission_denied') return `当前 AccessKey 无权访问${name}，请检查 RAM 权限`;
  if (status === 'invalid_credentials') return `AccessKey 或 AccessKey Secret 不正确，无法访问${name}`;
  if (status === 'quota_exceeded') return `${name}资源或操作数量已达到账号配额`;
  if (status === 'rate_limited') return `${name}接口请求过于频繁，请稍后重试`;
  if (status === 'timeout') return `连接${name}接口超时，请检查网络后重试`;
  if (status === 'network') return `无法连接${name}接口，请检查网络后重试`;
  if (status === 'unavailable') return `${name}服务暂时不可用，请稍后重试`;
  return '';
}

function normalizeError(error, service = '') {
  if (error instanceof AliyunServiceError) {
    const effectiveService = service || error.service || '';
    const serviceMessage = getServiceErrorMessage(effectiveService, error.code, '');
    if (serviceMessage) error.message = serviceMessage;
    error.service = effectiveService;
    error.status = effectiveService === 'oss' && error.code === 'UserDisable'
      ? 'not_opened_or_disabled' : getResourceStatus(error.code, error.message);
    if (!serviceMessage) error.message = getStatusErrorMessage(effectiveService, error.status) || error.message;
    return error;
  }
  const sourceMessage = String(error && error.message || '阿里云接口请求失败');
  const code = getErrorCode(error, sourceMessage);
  const requestId = getRequestId(error);
  const detail = sanitizeErrorDetail([
    sourceMessage,
    error && error.data && typeof error.data === 'object'
      ? JSON.stringify({ code: error.data.Code || error.data.code, message: error.data.Message || error.data.message, requestId })
      : '',
  ].filter(Boolean).join('\n'));
  const lower = `${code} ${sourceMessage}`.toLowerCase();
  const exactMessage = service === 'esa'
    ? (ESA_RECORD_ERROR_MESSAGES[code] || getServiceErrorMessage(service, code, ''))
    : service
      ? getServiceErrorMessage(service, code, '')
      : (ESA_RECORD_ERROR_MESSAGES[code] || OSS_ERROR_MESSAGES[code] || '');
  let message = exactMessage || sourceMessage;

  if (exactMessage) {
    // 精确错误码翻译优先于后面的通用网络、权限等判断。
  } else if (lower.includes('invalidaccesskey') || lower.includes('signaturedoesnotmatch')) {
    message = 'AccessKey 无效或 AccessKey Secret 不正确';
  } else if (lower.includes('forbidden') || lower.includes('unauthorized') || lower.includes('no permission') || lower.includes('nopermission') || lower.includes('accessdenied')) {
    message = '当前 AccessKey 没有此功能所需的 RAM 权限';
  } else if (lower.includes('throttl') || lower.includes('flow control')) {
    message = '阿里云接口请求过于频繁，请稍后重试';
  } else if (lower.includes('timeout') || lower.includes('timed out')) {
    message = '连接阿里云接口超时，请检查网络后重试';
  } else if (lower.includes('network') || lower.includes('enotfound') || lower.includes('econn')) {
    message = '无法连接阿里云接口，请检查网络后重试';
  }

  const normalized = new AliyunServiceError(message, code, requestId, detail);
  normalized.service = service;
  normalized.status = service === 'oss' && code === 'UserDisable'
    ? 'not_opened_or_disabled' : getResourceStatus(code, sourceMessage);
  if (!exactMessage) normalized.message = getStatusErrorMessage(service, normalized.status) || normalized.message;
  return normalized;
}

function createLimiter(limit) {
  const queue = [];
  let active = 0;
  const runNext = () => {
    while (active < limit && queue.length) {
      const task = queue.shift();
      active += 1;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        active -= 1;
        runNext();
      };
      Promise.resolve()
        .then(() => task.handler(release))
        .then(task.resolve, task.reject)
        .finally(release);
    }
  };
  return (handler, priority = false) => new Promise((resolve, reject) => {
    const task = { handler, resolve, reject, priority };
    const index = priority ? queue.findIndex(item => !item.priority) : -1;
    if (index < 0) queue.push(task);
    else queue.splice(index, 0, task);
    runNext();
  });
}

function isRetryableError(error) {
  return ['rate_limited', 'timeout', 'network', 'unavailable'].includes(error && error.status);
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// 复用 OSS 返回的归属信息，不为识别主账号额外发起请求。未获取时按本地账号隔离。
function accountQuotaKey(account) {
  const ownerId = listCache.get(`oss-buckets:${account.account_id}`)?.ownerId;
  return ownerId ? `owner:${ownerId}` : `account:${account.account_id}`;
}

function instanceQuotaKey(account, source, regionId) {
  return `${accountQuotaKey(account)}:${source}:instances:${regionId}`;
}

async function paceRequest(key, handler, interval = 150) {
  const now = Date.now();
  const at = Math.max(now, requestNextAt.get(key) || 0);
  requestNextAt.set(key, at + interval);
  if (at > now) await wait(at - now);
  return handler();
}

async function mapLimit(items, limit, handler) {
  const result = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      result[index] = await handler(items[index], index);
    }
  });
  await Promise.all(workers);
  return result;
}

async function paceEsaAnalyticsRequest(type, handler) {
  return runEsaAnalyticsTask[type](async () => {
    const delay = esaAnalyticsNextRequestAt[type] - Date.now();
    if (delay > 0) await wait(delay);
    try {
      return await handler();
    } finally {
      esaAnalyticsNextRequestAt[type] = Date.now() + ESA_ANALYTICS_MIN_INTERVAL;
    }
  });
}

function downloadHttpsBuffer(url, maxBytes = ESA_LOG_MAX_FILE_BYTES, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 3) return reject(new AliyunServiceError('访问 ESA 日志下载地址失败', 'EsaLogTooManyRedirects'));
    let target;
    try {
      target = new URL(/^https:\/\//i.test(String(url || '')) ? String(url) : `https://${url}`);
    } catch (_error) {
      return reject(new AliyunServiceError('ESA 日志下载地址不正确', 'InvalidEsaLogUrl'));
    }
    if (target.protocol !== 'https:' || !target.hostname.toLowerCase().endsWith('.aliyuncs.com')) {
      return reject(new AliyunServiceError('已阻止访问非阿里云官方的 ESA 日志地址', 'UnsafeEsaLogUrl'));
    }
    const request = https.get(target, { timeout: 20000 }, response => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        let redirectUrl;
        try {
          redirectUrl = new URL(response.headers.location, target).toString();
        } catch (_error) {
          return reject(new AliyunServiceError('ESA 日志跳转地址不正确', 'InvalidEsaLogRedirect'));
        }
        downloadHttpsBuffer(redirectUrl, maxBytes, redirects + 1).then(resolve, reject);
        return;
      }
      if (response.statusCode !== 200) {
        response.resume();
        reject(new AliyunServiceError(`ESA 日志下载失败（HTTP ${response.statusCode || 0}）`, 'EsaLogDownloadFailed'));
        return;
      }
      const declaredLength = Number(response.headers['content-length'] || 0);
      if (declaredLength > maxBytes) {
        response.resume();
        reject(new AliyunServiceError('ESA 日志文件超过单文件处理上限', 'EsaLogFileTooLarge'));
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > maxBytes) {
          response.destroy(new AliyunServiceError('ESA 日志文件超过单文件处理上限', 'EsaLogFileTooLarge'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => resolve(Buffer.concat(chunks)));
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new AliyunServiceError('下载 ESA 日志超时，请稍后重试', 'EsaLogDownloadTimeout')));
    request.on('error', reject);
  });
}

function forEachEsaLogRow(buffer, handler) {
  let content;
  try {
    content = zlib.gunzipSync(buffer, { maxOutputLength: ESA_LOG_MAX_UNCOMPRESSED_BYTES }).toString('utf8');
  } catch (_error) {
    if (buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) {
      throw new AliyunServiceError('ESA 日志解压失败或超过处理上限', 'EsaLogDecompressFailed');
    }
    if (buffer.length > ESA_LOG_MAX_UNCOMPRESSED_BYTES) {
      throw new AliyunServiceError('ESA 日志文件超过处理上限', 'EsaLogContentTooLarge');
    }
    content = buffer.toString('utf8');
  }
  String(content || '').split(/\r?\n/).forEach(line => {
    if (!line) return;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === 'object') handler(row);
    } catch (_error) {
      // 单行损坏不影响同一日志文件的其他记录。
    }
  });
}

function unique(values) {
  return Array.from(new Set((values || []).filter(Boolean)));
}

function finiteNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function isoTime(value) {
  return new Date(value).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function normalizeAnalyticsRange(options = {}) {
  const ranges = { today: 1, yesterday: 1, '24h': 1, '7d': 7, '30d': 30 };
  const range = Object.prototype.hasOwnProperty.call(ranges, options.range) ? options.range : 'today';
  const now = Date.now();
  const chinaOffset = 8 * 60 * 60 * 1000;
  const todayStart = Math.floor((now + chinaOffset) / 86400000) * 86400000 - chinaOffset;
  let start = now - 86400000;
  let end = now;
  if (range === 'today') start = todayStart;
  if (range === 'yesterday') {
    start = todayStart - 86400000;
    end = todayStart;
  }
  if (range === '7d') start = now - 7 * 86400000;
  if (range === '30d') start = now - 30 * 86400000;
  if (options.start_time && options.end_time) {
    const customStart = new Date(options.start_time).getTime();
    const customEnd = new Date(options.end_time).getTime();
    if (!Number.isFinite(customStart) || !Number.isFinite(customEnd) || customEnd <= customStart) {
      throw new AliyunServiceError('查询时间范围不正确', 'InvalidAnalyticsRange');
    }
    if (customEnd - customStart > 31 * 86400000) {
      throw new AliyunServiceError('单次最多查询 31 天数据', 'AnalyticsRangeTooLarge');
    }
    start = customStart;
    end = customEnd;
  }
  const span = end - start;
  const interval = span <= 3 * 86400000 ? 300 : span <= 14 * 86400000 ? 3600 : 86400;
  return { range, start, end, startTime: isoTime(start), endTime: isoTime(end), interval: String(interval) };
}

function analyticsCacheRangeKey(range, options = {}) {
  return options.start_time && options.end_time
    ? `${range.startTime}:${range.endTime}`
    : range.range;
}

function mergeAnalyticsSeries(seriesMap) {
  const timestamps = unique(Object.values(seriesMap).flatMap(points => (points || []).map(point => point.timestamp))).sort();
  const indexes = Object.fromEntries(Object.entries(seriesMap).map(([key, points]) => [key, new Map((points || []).map(point => [point.timestamp, point.value]))]));
  return timestamps.map(timestamp => ({
    timestamp,
    ...Object.fromEntries(Object.keys(seriesMap).map(key => [key, finiteNumber(indexes[key].get(timestamp))])),
  }));
}

function summarizeHttpCodes(rows) {
  let total = 0;
  let errors4xx = 0;
  let errors5xx = 0;
  (rows || []).forEach(row => {
    const codes = row && row.value && row.value.codeProportionData || [];
    codes.forEach(item => {
      const count = finiteNumber(item.count);
      total += count;
      if (String(item.code || '').startsWith('4')) errors4xx += count;
      if (String(item.code || '').startsWith('5')) errors5xx += count;
    });
  });
  return {
    total,
    error_4xx_rate: total ? errors4xx / total * 100 : 0,
    error_5xx_rate: total ? errors5xx / total * 100 : 0,
  };
}

function buildAnalyticsAlerts(summary) {
  const alerts = [];
  if (summary.error_5xx_rate >= 2) alerts.push({ level: 'danger', message: `5xx 错误率 ${summary.error_5xx_rate.toFixed(2)}%，建议优先检查源站和回源配置` });
  else if (summary.error_5xx_rate >= 0.5) alerts.push({ level: 'warning', message: `5xx 错误率 ${summary.error_5xx_rate.toFixed(2)}%，建议关注源站稳定性` });
  if (summary.error_4xx_rate >= 10) alerts.push({ level: 'warning', message: `4xx 错误率 ${summary.error_4xx_rate.toFixed(2)}%，建议检查热门 URL 和防护规则` });
  if (summary.cache_hit_rate !== null && summary.cache_hit_rate < 70) alerts.push({ level: 'warning', message: `缓存命中率仅 ${summary.cache_hit_rate.toFixed(2)}%，回源压力可能偏高` });
  if (summary.origin_ratio !== null && summary.origin_ratio > 50) alerts.push({ level: 'warning', message: `回源流量占比 ${summary.origin_ratio.toFixed(2)}%，建议检查缓存策略` });
  return alerts;
}

function normalizeNameServers(value) {
  const values = Array.isArray(value) ? value : String(value || '').split(',');
  return unique(values.map(item => String(item || '').trim().toLowerCase().replace(/\.$/, '')).filter(Boolean));
}

function isAliDnsNameServer(value) {
  return /(^|\.)(alidns\.com|hichina\.com)$/.test(String(value || '').toLowerCase());
}

function isEsaNameServer(value) {
  return /(^|\.)ialicdn\.com$/.test(String(value || '').toLowerCase());
}

function normalizeRecordStatus(status) {
  const value = String(status || '').toUpperCase();
  if (value === 'ENABLE') return 'Enable';
  if (value === 'DISABLE') return 'Disable';
  return String(status || '');
}

async function collectRecordPages(fetchPage) {
  const records = new Map();
  let total;
  let requestId = '';
  for (let page = 1; ; page += 1) {
    const result = await fetchPage(page);
    if (total === undefined) total = result.total;
    if (result.total !== total || (!result.data.length && records.size < total)) {
      throw new AliyunServiceError('解析记录在查询期间发生变化，请刷新后重试', 'RecordsChanged');
    }
    requestId = requestId || result.requestId || '';
    for (const record of result.data) {
      const id = String(record.record_id || '');
      if (!id || records.has(id)) throw new AliyunServiceError('查询记录出现重复，请刷新后重试', 'RecordsChanged');
      records.set(id, record);
    }
    if (records.size >= total) break;
  }
  if (records.size !== total) throw new AliyunServiceError('解析记录数量发生变化，请刷新后重试', 'RecordsChanged');
  return { data: [...records.values()], requestId };
}

function recordContentMatches(value, keyword) {
  if (value === null || value === undefined) return false;
  if (typeof value === 'object') return Object.values(value).some(item => recordContentMatches(item, keyword));
  return String(value).toLowerCase().includes(keyword);
}

function recordSearchPage(result, options, keyword, domainName = '') {
  const type = String(options.type || 'all').toUpperCase();
  const records = result.data.filter(record => {
    if (type !== 'ALL' && record.type.toUpperCase() !== type) return false;
    const hostname = record.record_name || (record.rr === '@' ? domainName : `${record.rr}.${domainName}`);
    return [record.rr, hostname, `${hostname}.`, record.value, record.record_data].some(value => recordContentMatches(value, keyword));
  });
  const page = Math.max(1, Number(options.page) || 1);
  const pageSize = Math.min(500, Math.max(1, Number(options.page_size) || 20));
  return { data: records.slice((page - 1) * pageSize, page * pageSize), total: records.length, page, page_size: pageSize, requestId: result.requestId };
}

// 主机名搜索兼容列表中展示的完整域名，以及跨越 RR 与主域名的部分内容。
function dnsHostKeyword(keyword, domainName) {
  const domain = domainName.toLowerCase().replace(/\.$/, '');
  keyword = keyword.replace(/\.$/, '');
  if (domain.includes(keyword.toLowerCase())) return '';
  const parts = keyword.split('.');
  for (let index = 1; index < parts.length; index += 1) {
    if (domain.startsWith(parts.slice(index).join('.').toLowerCase())) return parts.slice(0, index).join('.');
  }
  return keyword;
}

function isCdnNotOpenedError(error) {
  const code = String(error && (error.code || error.name) || '').toLowerCase();
  const message = String(error && error.message || '').toLowerCase();
  return code === 'cdnservicenotfound' || message.includes('does not open cdn service');
}

class AliyunService {
  getEsaUrlCacheLimitMb() {
    const configured = Number(pub.config_get('aliyun_cache_max_mb'));
    if (!Number.isFinite(configured)) return ESA_URL_CACHE_DEFAULT_MB;
    return Math.min(ESA_URL_CACHE_MAX_MB, Math.max(ESA_URL_CACHE_MIN_MB, Math.round(configured)));
  }

  esaUrlRankingTtl(range) {
    return ['today', '24h'].includes(range.range) ? ESA_URL_RANKING_LIVE_TTL : ESA_URL_RANKING_HISTORY_TTL;
  }

  cleanupEsaUrlRankingCache(now = Math.floor(Date.now() / 1000)) {
    const maxBytes = this.getEsaUrlCacheLimitMb() * 1024 * 1024;
    const memoryRows = [];
    for (const [key, value] of listCache.entries()) {
      if (!key.startsWith('esa-url-rankings:')) continue;
      if (now - Number(value.time || 0) >= ESA_URL_CACHE_RETENTION) {
        listCache.delete(key);
        continue;
      }
      memoryRows.push({ key, time: Number(value.time) || 0, size: Buffer.byteLength(JSON.stringify(value.data || {}), 'utf8') });
    }
    memoryRows.sort((a, b) => b.time - a.time);
    let memoryBytes = 0;
    memoryRows.forEach(row => {
      memoryBytes += row.size;
      if (memoryBytes > maxBytes) listCache.delete(row.key);
    });

    const cacheTable = pub.M('aliyun_esa_url_cache');
    cacheTable.where('update_time<?', now - ESA_URL_CACHE_RETENTION).delete();
    const rows = pub.M('aliyun_esa_url_cache')
      .field('cache_id, data_size')
      .order('update_time DESC, cache_id DESC')
      .select();
    let totalBytes = 0;
    const expiredIds = [];
    rows.forEach(row => {
      totalBytes += Math.max(0, Number(row.data_size) || 0);
      if (totalBytes > maxBytes) expiredIds.push(Number(row.cache_id));
    });
    if (expiredIds.length) {
      pub.M('aliyun_esa_url_cache').where(`cache_id IN (${expiredIds.map(() => '?').join(',')})`, expiredIds).delete();
    }
  }

  readEsaUrlRankingCache(cacheKey, ttl, now) {
    const row = pub.M('aliyun_esa_url_cache').where('cache_key=?', cacheKey).find();
    if (!row || now - Number(row.update_time || 0) >= ttl) return null;
    try {
      const data = JSON.parse(String(row.cache_data || '{}'));
      return data && typeof data === 'object' ? { ...data, cached: true } : null;
    } catch (_error) {
      pub.M('aliyun_esa_url_cache').where('cache_id=?', row.cache_id).delete();
      return null;
    }
  }

  writeEsaUrlRankingCache(cacheKey, accountId, data) {
    const cacheData = JSON.stringify(data);
    const now = Math.floor(Date.now() / 1000);
    pub.M('aliyun_esa_url_cache').exec(
      `INSERT INTO aliyun_esa_url_cache (cache_key, account_id, cache_data, data_size, update_time)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET account_id=excluded.account_id, cache_data=excluded.cache_data, data_size=excluded.data_size, update_time=excluded.update_time`,
      [cacheKey, Number(accountId) || 0, cacheData, Buffer.byteLength(cacheData, 'utf8'), now]
    );
    this.cleanupEsaUrlRankingCache(now);
  }

  clearEsaUrlRankingDiskCache(accountId) {
    pub.M('aliyun_esa_url_cache').where('account_id=?', Number(accountId) || 0).delete();
  }

  getEsaUrlCacheInfo() {
    this.cleanupEsaUrlRankingCache();
    const summary = pub.M('aliyun_esa_url_cache').query(
      'SELECT COUNT(*) AS entries, COALESCE(SUM(data_size), 0) AS used_bytes, MIN(update_time) AS oldest_time, MAX(update_time) AS newest_time FROM aliyun_esa_url_cache',
      []
    )[0] || {};
    const maxMb = this.getEsaUrlCacheLimitMb();
    return {
      entries: Number(summary.entries) || 0,
      used_bytes: Number(summary.used_bytes) || 0,
      max_bytes: maxMb * 1024 * 1024,
      max_mb: maxMb,
      retention_days: ESA_URL_CACHE_RETENTION / 86400,
      oldest_time: Number(summary.oldest_time) || 0,
      newest_time: Number(summary.newest_time) || 0,
    };
  }

  setEsaUrlCacheLimit(value) {
    const maxMb = Number(value);
    if (!Number.isInteger(maxMb) || maxMb < ESA_URL_CACHE_MIN_MB || maxMb > ESA_URL_CACHE_MAX_MB) {
      throw new AliyunServiceError(`缓存上限必须是 ${ESA_URL_CACHE_MIN_MB}–${ESA_URL_CACHE_MAX_MB} MB 的整数`, 'InvalidCacheLimit');
    }
    pub.config_set('aliyun_cache_max_mb', maxMb);
    this.cleanupEsaUrlRankingCache();
    return this.getEsaUrlCacheInfo();
  }

  clearEsaUrlCache() {
    for (const key of listCache.keys()) {
      if (key.startsWith('esa-url-rankings:')) listCache.delete(key);
    }
    const removed = pub.M('aliyun_esa_url_cache').where('1=1').delete();
    return { ...this.getEsaUrlCacheInfo(), removed };
  }

  updateResourceStatus(accountId, resourceKey, status) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_RESOURCE_STATUS, resourceKey)) return;
    const normalizedAccountId = Number(accountId) || 0;
    const account = pub.M('aliyun_account').where('account_id=?', normalizedAccountId).field('resource_status').find();
    if (!account) return;
    this.markSummaryResourceChanged(normalizedAccountId, resourceKey);
    pub.M('aliyun_account').where('account_id=?', normalizedAccountId).update({
      resource_status: JSON.stringify({ ...parseResourceStatus(account.resource_status), [resourceKey]: status }),
    });
  }

  updateResourceCount(accountId, field, value, status = 'active') {
    if (!['server_count', 'domain_count', 'esa_count', 'cdn_count', 'oss_count'].includes(field)) return;
    const normalizedAccountId = Number(accountId) || 0;
    const account = pub.M('aliyun_account').where('account_id=?', normalizedAccountId).field('resource_status').find();
    if (!account) return;
    const resourceKey = field.replace(/_count$/, '');
    this.markSummaryResourceChanged(normalizedAccountId, resourceKey);
    pub.M('aliyun_account').where('account_id=?', normalizedAccountId).update({
      [field]: Math.max(0, Number(value) || 0),
      resource_status: JSON.stringify({ ...parseResourceStatus(account.resource_status), [resourceKey]: status }),
    });
  }

  markSummaryResourceChanged(accountId, resourceKey) {
    const entry = summaryRequests.get(Number(accountId) || 0);
    if (!entry) return;
    entry.revisions[resourceKey] = (entry.revisions[resourceKey] || 0) + 1;
    entry.progress.delete(resourceKey);
  }

  getAccount(accountId) {
    const account = pub.M('aliyun_account').where('account_id=?', Number(accountId) || 0).find();
    if (!account) throw new AliyunServiceError('指定阿里云账号不存在', 'AccountNotFound');
    if (!account.access_key_id || !account.access_key_secret) {
      throw new AliyunServiceError('阿里云账号的 AccessKey 信息不完整', 'InvalidAccessKey');
    }
    return account;
  }

  createConfig(account, regionId = 'cn-hangzhou') {
    return {
      accessKeyId: account.access_key_id,
      accessKeySecret: account.access_key_secret,
      regionId,
      connectTimeout: 10000,
      readTimeout: 20000,
    };
  }

  createClients(account, regionId = 'cn-hangzhou') {
    const config = this.createConfig(account, regionId);
    // 每个地域只会用到部分产品，按需创建并在本次调用内复用。
    const clients = {};
    return {
      get bss() { return clients.bss ||= new Bss.default(config); },
      get cdn() { return clients.cdn ||= new Cdn.default(config); },
      get actionTrail() { return clients.actionTrail ||= new ActionTrail.default({ ...config, endpoint: 'actiontrail.cn-hangzhou.aliyuncs.com' }); },
      get domain() { return clients.domain ||= new Domain.default({ ...config, endpoint: 'domain.aliyuncs.com' }); },
      get dns() { return clients.dns ||= new AliDns.default({ ...config, endpoint: 'alidns.cn-hangzhou.aliyuncs.com' }); },
      get ecs() { return clients.ecs ||= new Ecs.default(config); },
      get esa() { return clients.esa ||= new Esa.default(config); },
      get sms() { return clients.sms ||= new Dysmsapi.default({ ...config, endpoint: 'dysmsapi.aliyuncs.com' }); },
    };
  }

  createCmsClient(account) {
    return new Cms.default({
      ...this.createConfig(account),
      endpoint: 'metrics.cn-hangzhou.aliyuncs.com',
    });
  }

  normalizeOssRegion(region) {
    const value = String(region || '').trim().toLowerCase();
    if (!/^oss-[a-z0-9-]+$/.test(value)) throw new AliyunServiceError('OSS 地域不正确', 'InvalidOssRegion');
    return value;
  }

  normalizeOssBucketName(bucket) {
    const value = String(bucket || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(value)) {
      throw new AliyunServiceError('Bucket 名称必须为 3–63 位小写字母、数字或中划线', 'InvalidBucketName');
    }
    return value;
  }

  normalizeOssObjectName(name) {
    const value = String(name || '').replace(/^\/+/, '');
    if (!value || Buffer.byteLength(value) > 1023 || /[\x00-\x1f\x7f]/.test(value)) {
      throw new AliyunServiceError('OSS 对象名称不正确', 'InvalidObjectName');
    }
    return value;
  }

  createOssClient(account, options = {}) {
    const region = this.normalizeOssRegion(options.region || 'oss-cn-hangzhou');
    const bucket = options.bucket ? this.normalizeOssBucketName(options.bucket) : undefined;
    return new OSS({
      accessKeyId: account.access_key_id,
      accessKeySecret: account.access_key_secret,
      region,
      bucket,
      secure: true,
      timeout: 30000,
    });
  }

  ossBucketView(bucket) {
    const name = this.normalizeOssBucketName(bucket.name);
    const region = this.normalizeOssRegion(bucket.region);
    return {
      name,
      region,
      creation_time: bucket.creationDate || '',
      storage_class: bucket.storageClass || bucket.StorageClass || '',
      endpoint: `${name}.${region}.aliyuncs.com`,
    };
  }

  async fetchOssBuckets(account, force = false) {
    const key = `oss-buckets:${account.account_id}`;
    const cached = listCache.get(key);
    const now = Math.floor(Date.now() / 1000);
    if (!force && cached && now - cached.time < SUMMARY_TTL) return cached.data;
    const existing = ossBucketRequests.get(key);
    if (existing) {
      if (!force || existing.force) return existing.promise;
      try { await existing.promise; } catch (_) {}
      return this.fetchOssBuckets(account, true);
    }
    const entry = { force, promise: null };
    entry.promise = this.fetchOssBucketsNow(account).then(({ data, ownerId }) => {
      if (ossBucketRequests.get(key) === entry) listCache.set(key, { time: Math.floor(Date.now() / 1000), data, ownerId });
      return data;
    }).finally(() => { if (ossBucketRequests.get(key) === entry) ossBucketRequests.delete(key); });
    ossBucketRequests.set(key, entry);
    return entry.promise;
  }

  async fetchOssBucketsNow(account) {
    const client = this.createOssClient(account);
    const buckets = [];
    let ownerId;
    let marker = '';
    do {
      const result = await this.request(
        () => client.listBuckets({ marker, 'max-keys': 100 }),
        'oss',
        { retries: READ_RETRY_COUNT }
      );
      ownerId = result.owner?.id || ownerId;
      buckets.push(...(result.buckets || []).map(item => this.ossBucketView(item)));
      marker = result.isTruncated && result.nextMarker ? String(result.nextMarker) : '';
    } while (marker && buckets.length < 1000);
    return { data: buckets, ownerId };
  }

  async getOssCount(account, force = false) {
    return (await this.fetchOssBuckets(account, force)).length;
  }

  getChinaDayRange() {
    const now = Date.now();
    const chinaOffset = 8 * 60 * 60 * 1000;
    const todayStart = Math.floor((now + chinaOffset) / 86400000) * 86400000 - chinaOffset;
    return {
      yesterdayStart: todayStart - 86400000,
      todayStart,
      now,
    };
  }

  async getOssBucketTraffic(accountId, account, buckets, force = false) {
    const names = unique((buckets || []).map(bucket => bucket.name));
    const cacheKey = `oss-traffic:${accountId}:${names.slice().sort().join(',')}`;
    const now = Math.floor(Date.now() / 1000);
    const cached = listCache.get(cacheKey);
    if (!force && cached && now - cached.time < OSS_TRAFFIC_TTL) return cached.data;

    if (!names.length) return { traffic: {}, update_time: now, error: '' };

    try {
      const cms = this.createCmsClient(account);
      const range = this.getChinaDayRange();
      const batches = [];
      for (let index = 0; index < names.length; index += 50) batches.push(names.slice(index, index + 50));
      const batchPoints = await mapLimit(batches, 2, async batch => {
        let nextToken = '';
        const points = [];
        do {
          const body = getBody(await this.request(() => cms.describeMetricList(new Cms.DescribeMetricListRequest({
            namespace: 'acs_oss_dashboard',
            metricName: 'MeteringInternetTX',
            dimensions: JSON.stringify(batch.map(BucketName => ({ BucketName }))),
            startTime: String(range.yesterdayStart - 1),
            endTime: String(range.now),
            period: '3600',
            length: '1440',
            nextToken: nextToken || undefined,
          })), 'oss'));
          if (body.success === false || (body.code && String(body.code) !== '200')) {
            throw new AliyunServiceError(body.message || 'OSS 流量查询失败', body.code || 'OssTrafficError', body.requestId || '');
          }
          try {
            const pagePoints = JSON.parse(body.datapoints || '[]');
            if (Array.isArray(pagePoints)) points.push(...pagePoints);
          } catch (_error) {
            throw new AliyunServiceError('阿里云返回的 OSS 流量数据格式不正确', 'InvalidOssTrafficData', body.requestId || '');
          }
          nextToken = String(body.nextToken || '');
        } while (nextToken);
        return points;
      });
      const points = batchPoints.flat();

      const traffic = Object.fromEntries(names.map(name => [name, { today: 0, yesterday: 0 }]));
      points.forEach(point => {
        const bucketName = String(point.BucketName || point.bucketName || '');
        const timestamp = Number(point.timestamp || 0);
        const value = Number(point.Value ?? point.value);
        if (!traffic[bucketName] || !Number.isFinite(timestamp) || !Number.isFinite(value) || value < 0) return;
        if (timestamp >= range.todayStart && timestamp <= range.now) traffic[bucketName].today += value;
        else if (timestamp >= range.yesterdayStart && timestamp < range.todayStart) traffic[bucketName].yesterday += value;
      });
      const data = { traffic, update_time: now, error: '' };
      listCache.set(cacheKey, { time: now, data });
      return data;
    } catch (error) {
      const normalized = normalizeError(error, 'oss');
      return { traffic: {}, update_time: 0, error: normalized.message };
    }
  }

  normalizeSmsPage(options = {}) {
    return {
      page: Math.max(1, Number(options.page) || 1),
      pageSize: Math.min(50, Math.max(1, Number(options.page_size) || 20)),
    };
  }

  normalizeSmsDate(value, fieldName) {
    const date = String(value || '').trim();
    if (!/^\d{8}$/.test(date)) {
      throw new AliyunServiceError(`${fieldName}必须使用 yyyyMMdd 格式`, 'InvalidSmsDate');
    }
    const year = Number(date.slice(0, 4));
    const month = Number(date.slice(4, 6));
    const day = Number(date.slice(6, 8));
    const parsed = new Date(Date.UTC(year, month - 1, day));
    if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) {
      throw new AliyunServiceError(`${fieldName}不是有效日期`, 'InvalidSmsDate');
    }
    return date;
  }

  getSmsResponseBody(response) {
    const body = getBody(response);
    if (body.code && String(body.code).toUpperCase() !== 'OK') {
      const error = new AliyunServiceError(body.message || '短信服务查询失败', body.code, body.requestId || '');
      error.service = 'sms';
      throw error;
    }
    return body;
  }

  async listSmsSigns(accountId, options = {}) {
    const account = this.getAccount(accountId);
    const { page, pageSize } = this.normalizeSmsPage(options);
    const client = this.createClients(account).sms;
    const body = this.getSmsResponseBody(await this.request(() => client.querySmsSignList(
      new Dysmsapi.QuerySmsSignListRequest({ pageIndex: page, pageSize })
    ), 'sms'));
    return {
      data: (body.smsSignList || []).map(item => ({
        sign_name: item.signName || '',
        audit_status: item.auditStatus || '',
        business_type: item.businessType || '',
        create_date: item.createDate || '',
        order_id: item.orderId || '',
        reject_date: item.reason && item.reason.rejectDate || '',
        reject_info: item.reason && item.reason.rejectInfo || '',
        reject_detail: item.reason && item.reason.rejectSubInfo || '',
      })),
      total: Number(body.totalCount || 0),
      page: Number(body.currentPage || page),
      page_size: Number(body.pageSize || pageSize),
      request_id: body.requestId || '',
    };
  }

  async getSmsSign(accountId, signName) {
    const account = this.getAccount(accountId);
    const name = String(signName || '').trim();
    if (!name) throw new AliyunServiceError('短信签名名称不能为空', 'SmsSignNameRequired');
    const client = this.createClients(account).sms;
    const body = this.getSmsResponseBody(await this.request(() => client.getSmsSign(
      new Dysmsapi.GetSmsSignRequest({ signName: name })
    ), 'sms'));
    return {
      sign_name: body.signName || name,
      sign_code: body.signCode || '',
      sign_status: String(body.signStatus ?? ''),
      sign_usage: body.signUsage || '',
      sign_tag: body.signTag || '',
      remark: body.remark || '',
      apply_scene: body.applyScene || '',
      create_date: body.createDate || '',
      audit_date: body.auditInfo && body.auditInfo.auditDate || '',
      reject_info: body.auditInfo && body.auditInfo.rejectInfo || '',
      order_id: body.orderId || '',
      qualification_id: body.qualificationId || '',
      third_party: Boolean(body.thirdParty),
      register_result: body.registerResult ?? null,
      isp_register_details: (body.signIspRegisterDetailList || []).map(item => ({
        operator_code: item.operatorCode || '',
        complete_time: item.operatorCompleteTime || '',
        status: item.registerStatus ?? null,
        reasons: (item.registerStatusReasons || []).map(reason => ({
          code: reason.reasonCode || '',
          descriptions: reason.reasonDescList || [],
        })),
      })),
      request_id: body.requestId || '',
    };
  }

  async listSmsTemplates(accountId, options = {}) {
    const account = this.getAccount(accountId);
    const { page, pageSize } = this.normalizeSmsPage(options);
    const client = this.createClients(account).sms;
    const body = this.getSmsResponseBody(await this.request(() => client.querySmsTemplateList(
      new Dysmsapi.QuerySmsTemplateListRequest({ pageIndex: page, pageSize })
    ), 'sms'));
    return {
      data: (body.smsTemplateList || []).map(item => ({
        template_code: item.templateCode || '',
        template_name: item.templateName || '',
        template_content: item.templateContent || '',
        template_type: item.outerTemplateType ?? item.templateType ?? null,
        audit_status: item.auditStatus || '',
        signature_name: item.signatureName || '',
        create_date: item.createDate || '',
        order_id: item.orderId || '',
        reject_date: item.reason && item.reason.rejectDate || '',
        reject_info: item.reason && item.reason.rejectInfo || '',
        reject_detail: item.reason && item.reason.rejectSubInfo || '',
      })),
      total: Number(body.totalCount || 0),
      page: Number(body.currentPage || page),
      page_size: Number(body.pageSize || pageSize),
      request_id: body.requestId || '',
    };
  }

  async getSmsTemplate(accountId, templateCode) {
    const account = this.getAccount(accountId);
    const code = String(templateCode || '').trim();
    if (!code) throw new AliyunServiceError('短信模板 Code 不能为空', 'SmsTemplateCodeRequired');
    const client = this.createClients(account).sms;
    const body = this.getSmsResponseBody(await this.request(() => client.getSmsTemplate(
      new Dysmsapi.GetSmsTemplateRequest({ templateCode: code })
    ), 'sms'));
    return {
      template_code: body.templateCode || code,
      template_name: body.templateName || '',
      template_content: body.templateContent || '',
      template_type: body.templateType ?? '',
      template_status: String(body.templateStatus ?? ''),
      intl_type: body.intlType ?? null,
      related_sign_name: body.relatedSignName || '',
      sign_list: body.signList && body.signList.signList || [],
      remark: body.remark || '',
      apply_scene: body.applyScene || '',
      create_date: body.createDate || '',
      audit_date: body.auditInfo && body.auditInfo.auditDate || '',
      reject_info: body.auditInfo && body.auditInfo.rejectInfo || '',
      order_id: body.orderId || '',
      variable_attribute: body.variableAttribute || '',
      request_id: body.requestId || '',
    };
  }

  async querySmsSendStatistics(accountId, options = {}) {
    const account = this.getAccount(accountId);
    const { page, pageSize } = this.normalizeSmsPage(options);
    const startDate = this.normalizeSmsDate(options.start_date, '开始日期');
    const endDate = this.normalizeSmsDate(options.end_date, '结束日期');
    if (startDate > endDate) throw new AliyunServiceError('开始日期不能晚于结束日期', 'InvalidSmsDateRange');
    const isGlobe = Number(options.is_globe) === 2 ? 2 : 1;
    const templateType = options.template_type === '' || options.template_type === undefined
      ? undefined
      : Number(options.template_type);
    if (templateType !== undefined && ![0, 1, 2, 3, 7].includes(templateType)) {
      throw new AliyunServiceError('短信模板类型不正确', 'InvalidSmsTemplateType');
    }
    const signName = String(options.sign_name || '').trim();
    const client = this.createClients(account).sms;
    const body = this.getSmsResponseBody(await this.request(() => client.querySendStatistics(
      new Dysmsapi.QuerySendStatisticsRequest({
        startDate,
        endDate,
        isGlobe,
        pageIndex: page,
        pageSize,
        signName: signName || undefined,
        templateType,
      })
    ), 'sms'));
    return {
      data: (body.data && body.data.targetList || []).map(item => ({
        send_date: item.sendDate || '',
        total_count: Number(item.totalCount || 0),
        success_count: Number(item.respondedSuccessCount || 0),
        failed_count: Number(item.respondedFailCount || 0),
        pending_count: Number(item.noRespondedCount || 0),
      })),
      total: Number(body.data && body.data.totalSize || 0),
      page,
      page_size: pageSize,
      request_id: body.requestId || '',
    };
  }

  async querySmsSendDetails(accountId, options = {}) {
    const account = this.getAccount(accountId);
    const { page, pageSize } = this.normalizeSmsPage(options);
    const phoneNumber = String(options.phone_number || '').trim();
    if (!/^\+?\d{6,20}$/.test(phoneNumber)) {
      throw new AliyunServiceError('请输入一个正确的短信接收手机号', 'InvalidSmsPhoneNumber');
    }
    const sendDate = this.normalizeSmsDate(options.send_date, '发送日期');
    const now = new Date();
    const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    const sendTime = Date.UTC(Number(sendDate.slice(0, 4)), Number(sendDate.slice(4, 6)) - 1, Number(sendDate.slice(6, 8)));
    if (sendTime > today || sendTime < today - (29 * 24 * 60 * 60 * 1000)) {
      throw new AliyunServiceError('发送日期必须在最近 30 天内', 'InvalidSmsDetailDateRange');
    }
    const bizId = String(options.biz_id || '').trim();
    const client = this.createClients(account).sms;
    const body = this.getSmsResponseBody(await this.request(() => client.querySendDetails(
      new Dysmsapi.QuerySendDetailsRequest({
        bizId: bizId || undefined,
        currentPage: page,
        pageSize,
        phoneNumber,
        sendDate,
      })
    ), 'sms'));
    return {
      data: (body.smsSendDetailDTOs && body.smsSendDetailDTOs.smsSendDetailDTO || []).map(item => ({
        content: item.content || '',
        error_code: item.errCode || '',
        out_id: item.outId || '',
        phone_number: item.phoneNum || '',
        receive_date: item.receiveDate || '',
        send_date: item.sendDate || '',
        send_status: Number(item.sendStatus || 0),
        template_code: item.templateCode || '',
      })),
      total: Number(body.totalCount || 0),
      page,
      page_size: pageSize,
      request_id: body.requestId || '',
    };
  }

  async listOssBuckets(accountId, options = {}, onProgress) {
    const account = this.getAccount(accountId);
    const keyword = String(options.keyword || '').trim().toLowerCase();
    const page = Math.max(1, Number(options.page) || 1);
    const pageSize = Math.min(options.include_stat === false ? 1000 : 100, Math.max(1, Number(options.page_size) || 20));
    const buckets = (await this.fetchOssBuckets(account, options.force === true))
      .filter(item => !keyword || item.name.includes(keyword) || item.region.includes(keyword));
    const pageBuckets = buckets.slice((page - 1) * pageSize, page * pageSize);
    const data = pageBuckets.map(bucket => ({ ...bucket, object_count: null, storage_size: null, stat_error: '', stat_pending: true, today_traffic: null, yesterday_traffic: null, traffic_error: '', traffic_update_time: 0, traffic_pending: true }));
    const progress = () => { if (typeof onProgress === 'function') onProgress({ data: data.map(item => ({ ...item })), total: buckets.length, page, page_size: pageSize, loading: true }); };
    if (options.include_stat !== false) progress();
    const stats = options.include_stat === false ? Promise.resolve() : mapLimit(pageBuckets, MAX_REGION_CONCURRENCY, async (bucket, index) => {
      try {
        const client = this.createOssClient(account, { bucket: bucket.name, region: bucket.region });
        const result = await this.request(() => client.getBucketStat(bucket.name), 'oss');
        Object.assign(data[index], {
          object_count: Number(result.stat && result.stat.ObjectCount || 0),
          storage_size: Number(result.stat && result.stat.Storage || 0),
          stat_error: '',
        });
      } catch (error) {
        const normalized = normalizeError(error, 'oss');
        data[index].stat_error = normalized.message;
      }
      data[index].stat_pending = false;
      progress();
    });
    const traffic = options.include_stat === false ? Promise.resolve() : this.getOssBucketTraffic(accountId, account, pageBuckets, options.force === true).then(result => {
      data.forEach(bucket => {
        const item = result.traffic[bucket.name];
        Object.assign(bucket, { today_traffic: item ? item.today : null, yesterday_traffic: item ? item.yesterday : null, traffic_error: result.error, traffic_update_time: result.update_time, traffic_pending: false });
      });
      progress();
    });
    await Promise.all([stats, traffic]);
    if (!keyword) this.updateResourceCount(accountId, 'oss_count', buckets.length);
    return {
      data: options.include_stat === false ? pageBuckets : data,
      total: buckets.length,
      page,
      page_size: pageSize,
    };
  }

  async createOssBucket(accountId, data = {}) {
    const account = this.getAccount(accountId);
    const name = this.normalizeOssBucketName(data.name);
    const region = this.normalizeOssRegion(data.region);
    const storageClass = String(data.storage_class || 'Standard');
    const acl = String(data.acl || 'private');
    if (!['Standard', 'IA', 'Archive', 'ColdArchive', 'DeepColdArchive'].includes(storageClass)) {
      throw new AliyunServiceError('OSS 存储类型不正确', 'InvalidStorageClass');
    }
    if (!['private', 'public-read', 'public-read-write'].includes(acl)) {
      throw new AliyunServiceError('OSS 访问权限不正确', 'InvalidBucketAcl');
    }
    const client = this.createOssClient(account, { region });
    await this.request(() => client.putBucket(name, { storageClass, acl }), 'oss');
    this.clearResourceCache(accountId, 'oss');
    return this.ossBucketView({ name, region, storageClass, creationDate: new Date().toISOString() });
  }

  async deleteOssBucket(accountId, bucket, region) {
    const account = this.getAccount(accountId);
    const name = this.normalizeOssBucketName(bucket);
    const client = this.createOssClient(account, { bucket: name, region });
    await this.request(() => client.deleteBucket(name), 'oss');
    this.clearResourceCache(accountId, 'oss');
    return { name };
  }

  async listOssObjects(accountId, options = {}) {
    const account = this.getAccount(accountId);
    const bucket = this.normalizeOssBucketName(options.bucket);
    const region = this.normalizeOssRegion(options.region);
    const prefix = String(options.prefix || '').replace(/^\/+/, '').slice(0, 1023);
    const marker = String(options.marker || '').slice(0, 1023);
    const pageSize = Math.min(100, Math.max(1, Number(options.page_size) || 20));
    const page = Math.max(1, Number(options.page) || 1);
    const sort = ['size_desc', 'size_asc', 'modified_desc', 'modified_asc'].includes(String(options.sort))
      ? String(options.sort)
      : 'name';
    const client = this.createOssClient(account, { bucket, region });
    const imagePattern = /\.(?:avif|bmp|gif|ico|jfif|jpe?g|pjp|pjpeg|png|svg|webp)$/i;
    const objectView = item => {
      const name = String(item.name || '');
      const isDirectory = name.endsWith('/');
      return {
        name,
        size: isDirectory ? 0 : Number(item.size || 0),
        is_directory: isDirectory,
        last_modified: item.lastModified || '',
        etag: String(item.etag || '').replace(/^"|"$/g, ''),
        storage_class: item.storageClass || item.type || '',
        preview_url: !isDirectory && imagePattern.test(name)
          ? client.signatureUrl(name, { expires: 300 })
          : '',
      };
    };
    const directoryView = name => ({
      name: String(name),
      size: 0,
      is_directory: true,
      last_modified: '',
      etag: '',
      storage_class: '',
      preview_url: '',
    });
    const mergePage = result => {
      const directories = (result.prefixes || []).map(directoryView);
      const directoryNames = new Set(directories.map(item => item.name));
      return [...directories, ...(result.objects || []).map(objectView).filter(item => !directoryNames.has(item.name))];
    };

    if (sort === 'name') {
      const result = await this.request(() => client.list({ prefix, marker, delimiter: '/', 'max-keys': pageSize }), 'oss');
      return {
        data: mergePage(result),
        next_marker: result.isTruncated ? String(result.nextMarker || '') : '',
        total: null,
        page,
        sort,
        prefix,
        page_size: pageSize,
      };
    }

    const cacheKey = `oss-objects:${accountId}:${encodeURIComponent(bucket)}:${JSON.stringify([region, prefix])}`;
    if (options.force === true) { listCache.delete(cacheKey); ossObjectRequests.delete(cacheKey); }
    const cached = listCache.get(cacheKey);
    let uniqueItems;
    if (cached && Date.now() - cached.time < 30000) uniqueItems = cached.data.slice();
    else {
      let pending = ossObjectRequests.get(cacheKey);
      if (!pending) {
        pending = (async () => {
          const allItems = [];
          let scanMarker = '';
          do {
            const result = await this.request(() => client.list({ prefix, marker: scanMarker, delimiter: '/', 'max-keys': 1000 }), 'oss');
            allItems.push(...mergePage(result));
            scanMarker = result.isTruncated && result.nextMarker ? String(result.nextMarker) : '';
          } while (scanMarker);
          return Array.from(new Map(allItems.map(item => [item.name, item])).values());
        })().then(data => {
          if (ossObjectRequests.get(cacheKey) === pending && data.length <= 5000) {
            const now = Date.now();
            const keys = [];
            for (const [key, value] of listCache) {
              if (!key.startsWith('oss-objects:')) continue;
              if (now - value.time >= 30000) listCache.delete(key);
              else keys.push(key);
            }
            while (keys.length >= 10) listCache.delete(keys.shift());
            listCache.set(cacheKey, { time: now, data });
          }
          return data;
        }).finally(() => { if (ossObjectRequests.get(cacheKey) === pending) ossObjectRequests.delete(cacheKey); });
        ossObjectRequests.set(cacheKey, pending);
      }
      uniqueItems = (await pending).slice();
    }
    const timeValue = item => {
      const value = new Date(item.last_modified || '').getTime();
      return Number.isNaN(value) ? 0 : value;
    };
    uniqueItems.sort((left, right) => {
      if (left.is_directory !== right.is_directory) return left.is_directory ? -1 : 1;
      if (left.is_directory) return left.name.localeCompare(right.name);
      const leftValue = sort.startsWith('size') ? left.size : timeValue(left);
      const rightValue = sort.startsWith('size') ? right.size : timeValue(right);
      const difference = leftValue - rightValue;
      return difference ? (sort.endsWith('_asc') ? difference : -difference) : left.name.localeCompare(right.name);
    });
    const offset = (page - 1) * pageSize;
    return {
      data: uniqueItems.slice(offset, offset + pageSize),
      next_marker: '',
      total: uniqueItems.length,
      page,
      sort,
      prefix,
      page_size: pageSize,
    };
  }

  async uploadOssObjects(accountId, data, filePaths) {
    const account = this.getAccount(accountId);
    const bucket = this.normalizeOssBucketName(data.bucket);
    const region = this.normalizeOssRegion(data.region);
    const prefix = String(data.prefix || '').replace(/^\/+|\/+$/g, '');
    const client = this.createOssClient(account, { bucket, region });
    const results = [];
    for (const file of filePaths) {
      const objectName = this.normalizeOssObjectName([prefix, require('path').basename(file)].filter(Boolean).join('/'));
      await this.request(() => client.put(objectName, file), 'oss');
      this.clearOssObjectCache(accountId, bucket);
      results.push({ name: objectName });
    }
    return results;
  }

  async downloadOssObject(accountId, data, destination) {
    const account = this.getAccount(accountId);
    const bucket = this.normalizeOssBucketName(data.bucket);
    const region = this.normalizeOssRegion(data.region);
    const objectName = this.normalizeOssObjectName(data.object_name);
    const client = this.createOssClient(account, { bucket, region });
    await this.request(() => client.get(objectName, destination), 'oss');
    return { name: objectName };
  }

  async deleteOssObjects(accountId, data = {}) {
    const account = this.getAccount(accountId);
    const bucket = this.normalizeOssBucketName(data.bucket);
    const region = this.normalizeOssRegion(data.region);
    const names = unique((Array.isArray(data.object_names) ? data.object_names : []).map(item => this.normalizeOssObjectName(item)));
    if (!names.length) throw new AliyunServiceError('请先选择 OSS 对象', 'ObjectRequired');
    if (names.length > 100) throw new AliyunServiceError('单次最多删除 100 个 OSS 对象', 'TooManyObjects');
    const client = this.createOssClient(account, { bucket, region });
    const results = await mapLimit(names, MAX_REGION_CONCURRENCY, async name => {
      try {
        await this.request(() => client.delete(name), 'oss');
        return { name, success: true };
      } catch (error) {
        const normalized = normalizeError(error, 'oss');
        return { name, success: false, message: normalized.message, errorCode: normalized.code, requestId: normalized.requestId };
      }
    });
    this.clearOssObjectCache(accountId, bucket);
    return {
      success_count: results.filter(item => item.success).length,
      failure_count: results.filter(item => !item.success).length,
      failures: results.filter(item => !item.success),
    };
  }

  getSwasEndpoint(regionId, endpoint = '') {
    const normalizedRegionId = String(regionId || '').trim().toLowerCase();
    if (!/^[a-z0-9-]+$/.test(normalizedRegionId)) {
      throw new AliyunServiceError('轻量服务器地域信息不正确', 'InvalidSwasRegion');
    }
    const normalizedEndpoint = String(endpoint || `swas.${normalizedRegionId}.aliyuncs.com`)
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/$/, '');
    if (normalizedEndpoint !== `swas.${normalizedRegionId}.aliyuncs.com`) {
      throw new AliyunServiceError('轻量服务器接口地址不正确', 'InvalidSwasEndpoint');
    }
    return normalizedEndpoint;
  }

  createSwasClient(account, regionId, endpoint = '') {
    const config = this.createConfig(account, regionId);
    return new Swas.default({
      ...config,
      endpoint: this.getSwasEndpoint(regionId, endpoint),
    });
  }

  async request(handler, service = '', options = {}) {
    const retries = Math.max(0, Number(options.retries) || 0);
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await handler();
      } catch (error) {
        const normalized = normalizeError(error, service);
        if (attempt >= retries || !isRetryableError(normalized)) throw normalized;
        const baseDelay = normalized.status === 'rate_limited' ? 1000 : 350;
        const delay = baseDelay * (2 ** attempt) + Math.floor(Math.random() * 200);
        await wait(delay);
      }
    }
  }

  async queryBalance(account) {
    const { bss } = this.createClients(account);
    const body = await this.request(async () => {
      const result = getBody(await paceRequest(
        `${accountQuotaKey(account)}:bss:balance`, () => bss.queryAccountBalance(), 110
      ));
      if (result.success === false) {
        throw new AliyunServiceError(result.message || '查询账号余额失败', result.code || 'BalanceQueryFailed', result.requestId, result.message || '');
      }
      return result;
    }, 'balance', { retries: READ_RETRY_COUNT });
    return {
      balance: body.data && body.data.availableAmount || '',
      currency: body.data && body.data.currency || 'CNY',
      requestId: body.requestId || '',
    };
  }

  async refreshBalance(accountId) {
    const account = this.getAccount(accountId);
    try {
      const result = await this.queryBalance(account);
      const refreshTime = Math.floor(Date.now() / 1000);
      const latestAccount = pub.M('aliyun_account').where('account_id=?', account.account_id).field('resource_status').find();
      pub.M('aliyun_account').where('account_id=?', account.account_id).update({
        balance: result.balance,
        balance_currency: result.currency,
        balance_refresh_time: refreshTime,
        resource_status: JSON.stringify({ ...parseResourceStatus(latestAccount && latestAccount.resource_status), balance: 'active' }),
      });
      return {
        balance: result.balance,
        balance_currency: result.currency,
        balance_refresh_time: refreshTime,
        requestId: result.requestId,
      };
    } catch (error) {
      const normalized = normalizeError(error, 'balance');
      this.updateResourceStatus(account.account_id, 'balance', normalized.status);
      throw normalized;
    }
  }

  async getRegions(account, source) {
    const key = `${account.account_id}:${source}`;
    const cached = regionCache.get(key);
    const now = Math.floor(Date.now() / 1000);
    if (cached && now - cached.time < REGION_TTL) return cached.data;
    if (regionRequests.has(key)) return regionRequests.get(key);
    const request = this.fetchRegions(account, source).then(regions => {
      if (regionRequests.get(key) === request) regionCache.set(key, { time: Math.floor(Date.now() / 1000), data: regions });
      return regions;
    }).finally(() => {
      if (regionRequests.get(key) === request) regionRequests.delete(key);
    });
    regionRequests.set(key, request);
    return request;
  }

  async fetchRegions(account, source) {
    let regions = [];
    if (source === 'ecs') {
      const clients = this.createClients(account);
      const response = await this.request(() => clients.ecs.describeRegions(new Ecs.DescribeRegionsRequest({
        acceptLanguage: 'zh-CN',
        resourceType: 'instance',
      })), 'server', { retries: READ_RETRY_COUNT });
      regions = ((getBody(response).regions || {}).region || []).map(item => ({
        region_id: item.regionId,
        name: item.localName || item.regionId,
      }));
    } else {
      const swas = this.createSwasClient(account, SWAS_BOOTSTRAP_REGION);
      const response = await this.request(() => swas.listRegions(new Swas.ListRegionsRequest({
        acceptLanguage: 'zh-CN',
      })), 'server', { retries: READ_RETRY_COUNT });
      regions = (getBody(response).regions || []).map(item => ({
        region_id: item.regionId,
        name: item.localName || item.regionId,
        endpoint: item.regionEndpoint || '',
      }));
    }

    regions = regions.filter(item => item.region_id);
    return regions;
  }

  async getResourceCount(account, source, runTask = handler => handler(), isCurrent = () => true, force = false) {
    const regions = await runTask(() => runServerDiscoveryTask(
      () => isCurrent() ? this.getRegions(account, source) : [], true
    ));
    const failures = [];
    let count = 0;
    const now = Math.floor(Date.now() / 1000);
    const regionKey = region => `${account.account_id}:${source}:${region.region_id}`;
    const occupied = [], pending = [];
    for (const region of regions) {
      const cached = resourceRegionCache.get(regionKey(region));
      // 只跳过近期确认过的空地域，不续期。手动刷新始终扫描全部地域。
      if (!force && cached?.count === 0 && now - cached.time < EMPTY_REGION_TTL) continue;
      if (cached?.count > 0) occupied.push(region);
      else pending.push(region);
    }
    const targets = occupied.concat(pending);
    await mapLimit(targets, SUMMARY_REGION_CONCURRENCY, (region, index) => runTask(() => runServerDiscoveryTask(async () => {
      try {
        if (!isCurrent()) return;
        const params = { regionId: region.region_id, pageNumber: 1, pageSize: 1 };
        const client = source === 'ecs'
          ? this.createClients(account, region.region_id).ecs
          : this.createSwasClient(account, region.region_id, region.endpoint);
        const response = await this.request(() => paceRequest(instanceQuotaKey(account, source, region.region_id), () => source === 'ecs'
          ? client.describeInstances(new Ecs.DescribeInstancesRequest(params))
          : client.listInstances(new Swas.ListInstancesRequest(params))), 'server', { retries: READ_RETRY_COUNT });
        const regionCount = Number(getBody(response).totalCount ?? NaN);
        if (!Number.isSafeInteger(regionCount) || regionCount < 0) throw new AliyunServiceError('服务器数量返回异常', 'InvalidServerCount');
        count += regionCount;
        if (isCurrent()) resourceRegionCache.set(regionKey(region), {
          time: Math.floor(Date.now() / 1000),
          count: regionCount,
        });
      } catch (error) {
        if (isCurrent()) resourceRegionCache.delete(regionKey(region));
        const normalized = normalizeError(error, 'server');
        failures.push({ region_id: region.region_id, errorCode: normalized.code, message: normalized.message, requestId: normalized.requestId, detail: normalized.detail });
      }
    }, index < occupied.length)));
    if (targets.length && failures.length === targets.length) throw new AliyunServiceError(failures[0].message, failures[0].errorCode, failures[0].requestId, failures[0].detail);
    return { count, failures };
  }

  async getDomainCount(account) {
    const { dns } = this.createClients(account);
    const response = await this.request(() => dns.describeDomains(new AliDns.DescribeDomainsRequest({
      pageNumber: 1,
      pageSize: 1,
      lang: 'zh',
    })), 'domain', { retries: READ_RETRY_COUNT });
    return Number(getBody(response).totalCount || 0);
  }

  async getEsaCount(account) {
    const { esa } = this.createClients(account);
    const response = await this.request(() => esa.listSites(new Esa.ListSitesRequest({
      pageNumber: 1,
      pageSize: 1,
    })), 'esa', { retries: READ_RETRY_COUNT });
    return Number(getBody(response).totalCount || 0);
  }

  async getCdnCount(account) {
    const { cdn } = this.createClients(account);
    try {
      const response = await this.request(() => cdn.describeUserDomains(new Cdn.DescribeUserDomainsRequest({
        pageNumber: 1,
        pageSize: 1,
        checkDomainShow: true,
      })), 'cdn', { retries: READ_RETRY_COUNT });
      return { count: Number(getBody(response).totalCount || 0), status: 'active' };
    } catch (error) {
      if (isCdnNotOpenedError(error)) return { count: 0, status: 'not_opened' };
      throw error;
    }
  }

  async refreshSummary(accountId, force = false, onProgress) {
    const normalizedAccountId = Number(accountId) || 0;
    const existing = summaryRequests.get(normalizedAccountId);
    if (existing && force && !existing.force && !existing.started) existing.force = true;
    if (existing && force && !existing.force) {
      try { await existing.promise; } catch (_) {}
      return this.refreshSummary(normalizedAccountId, true, onProgress);
    }
    if (existing) {
      if (typeof onProgress === 'function') {
        existing.listeners.add(onProgress);
        for (const value of existing.progress.values()) { try { onProgress(value); } catch (_) {} }
      }
      try { return await existing.promise; }
      finally { if (typeof onProgress === 'function') existing.listeners.delete(onProgress); }
    }
    const entry = { force, started: false, listeners: new Set(), progress: new Map(), revisions: {}, promise: null };
    if (typeof onProgress === 'function') entry.listeners.add(onProgress);
    const isCurrent = () => summaryRequests.get(normalizedAccountId) === entry;
    const notify = data => {
      if (!isCurrent()) return;
      entry.progress.set(data.stage === 'resource' ? data.key : 'stage', data);
      for (const listener of entry.listeners) { try { listener(data); } catch (_) {} }
    };
    summaryRequests.set(normalizedAccountId, entry);
    notify({ stage: 'queued' });
    entry.promise = runSummaryTask(release => {
      if (!isCurrent()) throw new AliyunServiceError('账号配置已变化，请重新刷新', 'SummaryInvalidated');
      entry.started = true;
      notify({ stage: 'started' });
      return this.refreshSummaryNow(normalizedAccountId, entry.force, notify, isCurrent, entry, release);
    }, force).then(data => {
      if (!isCurrent()) throw new AliyunServiceError('账号配置已变化，请重新刷新', 'SummaryInvalidated');
      return data;
    }).finally(() => { if (isCurrent()) summaryRequests.delete(normalizedAccountId); });
    return entry.promise;
  }

  async refreshSummaryNow(accountId, force = false, onProgress = () => {}, isCurrent = () => true, entry = null, release = () => {}) {
    const account = this.getAccount(accountId);
    const now = Math.floor(Date.now() / 1000);
    if (!force && account.resource_refresh_time && now - Number(account.resource_refresh_time) < SUMMARY_TTL) {
      return this.safeAccount(account);
    }
    const initialRevisions = { ...(entry?.revisions || {}) };
    const resourceCurrent = key => !entry || (entry.revisions[key] || 0) === (initialRevisions[key] || 0);

    const limitAccountTask = createLimiter(MAX_ACCOUNT_REQUEST_CONCURRENCY);
    const runAccountTask = handler => limitAccountTask(() => {
      if (!isCurrent()) throw new AliyunServiceError('账号配置已变化，请重新刷新', 'SummaryInvalidated');
      return handler();
    });
    let balanceCompletedAt = now;
    const publish = (key, promise, fields) => promise.then(value => {
      if (isCurrent() && resourceCurrent(key)) {
        const update = fields(value);
        onProgress({ stage: 'resource', key, status: key === 'cdn' ? value.status : 'active', fields: update });
      }
      return value;
    }, error => {
      if (isCurrent() && resourceCurrent(key)) onProgress({ stage: 'resource', key, status: normalizeError(error, key).status, fields: {} });
      throw error;
    });
    const balance = publish('balance', runAccountTask(() => this.queryBalance(account)), value => {
      balanceCompletedAt = Math.floor(Date.now() / 1000);
      return { balance: value.balance, balance_currency: value.currency, balance_refresh_time: balanceCompletedAt };
    });
    const domain = publish('domain', runAccountTask(() => this.getDomainCount(account)), value => ({ domain_count: value }));
    const esa = publish('esa', runAccountTask(() => this.getEsaCount(account)), value => ({ esa_count: value }));
    const cdn = publish('cdn', runAccountTask(() => this.getCdnCount(account)), value => ({ cdn_count: value.count, cdn_status: value.status }));
    const oss = publish('oss', runAccountTask(() => this.getOssCount(account, force)), value => ({ oss_count: value }));
    const serverCurrent = () => isCurrent() && resourceCurrent('server');
    const ecs = this.getResourceCount(account, 'ecs', runAccountTask, serverCurrent, force);
    const swas = this.getResourceCount(account, 'swas', runAccountTask, serverCurrent, force);
    const servers = Promise.allSettled([ecs, swas]).then(results => {
      if (!serverCurrent()) return results;
      const fulfilled = results.filter(result => result.status === 'fulfilled');
      const complete = fulfilled.length === results.length && fulfilled.every(result => !result.value.failures.length);
      const failed = results.find(result => result.status === 'rejected');
      const status = complete ? 'active' : fulfilled.length ? 'partial' : normalizeError(failed?.reason, 'server').status;
      const fields = complete ? { server_count: fulfilled.reduce((sum, result) => sum + result.value.count, 0) } : {};
      onProgress({ stage: 'resource', key: 'server', status, fields });
      return results;
    });
    const [balanceResult, domainResult, esaResult, cdnResult, ossResult] = await Promise.allSettled([balance, domain, esa, cdn, oss]);
    // 地域扫描由独立的全局队列限流，后续账号的余额等数据无需排在扫描之后。
    release();
    const [ecsResult, swasResult] = await servers;
    if (!isCurrent()) throw new AliyunServiceError('账号配置已变化，请重新刷新', 'SummaryInvalidated');
    const update = { resource_refresh_time: ['server', 'domain', 'esa', 'cdn', 'oss'].every(resourceCurrent) ? Math.floor(Date.now() / 1000) : 0 };
    const latestAccount = pub.M('aliyun_account').where('account_id=?', account.account_id).find();
    if (!latestAccount) throw new AliyunServiceError('指定阿里云账号不存在', 'AccountNotFound');
    const resourceStatus = parseResourceStatus(latestAccount.resource_status);
    const errors = [];
    const addError = (source, error, resourceKey, updateStatus = true) => {
      const normalized = normalizeError(error, resourceKey || '');
      if (resourceKey && updateStatus) resourceStatus[resourceKey] = normalized.status;
      errors.push({
        source,
        message: normalized.message,
        code: normalized.code,
        requestId: normalized.requestId,
        detail: normalized.detail,
      });
    };

    const hasNewerBalance = Number(latestAccount.balance_refresh_time || 0) > balanceCompletedAt;
    if (balanceResult.status === 'fulfilled' && !hasNewerBalance) {
      resourceStatus.balance = 'active';
      update.balance = balanceResult.value.balance;
      update.balance_currency = balanceResult.value.currency;
      update.balance_refresh_time = balanceCompletedAt;
    } else if (balanceResult.status === 'rejected' && !hasNewerBalance) addError('账号余额', balanceResult.reason, 'balance');

    if (resourceCurrent('domain')) {
      if (domainResult.status === 'fulfilled') {
        resourceStatus.domain = 'active';
        update.domain_count = domainResult.value;
      } else addError('域名解析', domainResult.reason, 'domain');
    }

    if (resourceCurrent('esa')) {
      if (esaResult.status === 'fulfilled') {
        resourceStatus.esa = 'active';
        update.esa_count = esaResult.value;
      } else addError('ESA', esaResult.reason, 'esa');
    }

    if (resourceCurrent('cdn')) {
      if (cdnResult.status === 'fulfilled') {
        update.cdn_count = cdnResult.value.count;
        update.cdn_status = cdnResult.value.status;
        resourceStatus.cdn = cdnResult.value.status;
      } else addError('CDN', cdnResult.reason, 'cdn');
    }

    if (resourceCurrent('oss')) {
      if (ossResult.status === 'fulfilled') {
        resourceStatus.oss = 'active';
        update.oss_count = ossResult.value;
      } else addError('OSS', ossResult.reason, 'oss');
    }

    let serverCount = 0;
    let hasServerResult = false;
    let serverComplete = true;
    let firstServerError = null;
    for (const [source, result] of resourceCurrent('server') ? [['ECS', ecsResult], ['轻量服务器', swasResult]] : []) {
      if (result.status === 'fulfilled') {
        hasServerResult = true;
        serverCount += result.value.count;
        if (result.value.failures.length) serverComplete = false;
        result.value.failures.forEach(item => {
          const error = new AliyunServiceError(item.message, item.errorCode, item.requestId, item.detail);
          firstServerError = firstServerError || error;
          addError(item.region_id ? `${source}（${item.region_id}）` : source, error, 'server', false);
        });
      } else {
        serverComplete = false;
        firstServerError = firstServerError || result.reason;
        addError(source, result.reason, 'server', false);
      }
    }
    if (hasServerResult && serverComplete) {
      resourceStatus.server = 'active';
      update.server_count = serverCount;
      const serversKey = `servers:${account.account_id}`;
      const cached = listCache.get(serversKey);
      if (cached && cached.data.data.length !== serverCount) listCache.delete(serversKey);
    } else if (hasServerResult) {
      resourceStatus.server = 'partial';
    } else if (firstServerError) {
      resourceStatus.server = normalizeError(firstServerError, 'server').status;
    }
    update.resource_status = JSON.stringify(resourceStatus);
    update.resource_error = errors.map(item => item.message).filter((item, index, all) => all.indexOf(item) === index).join('；');
    update.resource_error_detail = errors.map(item => {
      const lines = [
        item.source ? `接口：${item.source}` : '',
        item.message,
        item.code ? `错误码：${item.code}` : '',
        item.requestId ? `RequestId：${item.requestId}` : '',
        item.detail ? `详情：${item.detail}` : '',
      ];
      return lines.filter(Boolean).join('\n');
    }).filter((item, index, all) => item && all.indexOf(item) === index).join('\n\n');

    pub.M('aliyun_account').where('account_id=?', account.account_id).update(update);
    return this.safeAccount(pub.M('aliyun_account').where('account_id=?', account.account_id).find());
  }

  safeAccount(account) {
    if (!account) return null;
    return {
      account_id: account.account_id,
      group_id: account.group_id,
      remark: account.remark,
      access_key_id: account.access_key_id,
      balance: account.balance,
      balance_currency: account.balance_currency || 'CNY',
      balance_refresh_time: Number(account.balance_refresh_time || 0),
      server_count: Number(account.server_count),
      domain_count: Number(account.domain_count),
      esa_count: Number(account.esa_count),
      cdn_count: Number(account.cdn_count),
      cdn_status: account.cdn_status || 'unknown',
      oss_count: Number(account.oss_count),
      resource_status: parseResourceStatus(account.resource_status),
      sort: Number(account.sort),
      addtime: Number(account.addtime),
      update_time: Number(account.update_time),
      resource_refresh_time: Number(account.resource_refresh_time || 0),
      resource_error: account.resource_error || '',
      resource_error_detail: account.resource_error_detail || '',
    };
  }

  normalizeEcsInstance(instance, regionId, regionName = regionId) {
    return {
      source: 'ecs',
      instance_id: instance.instanceId,
      created_time: instance.creationTime || '',
      name: instance.instanceName || instance.instanceId,
      region_id: instance.regionId || regionId,
      region_name: regionName || instance.regionId || regionId,
      network_type: instance.instanceNetworkType || 'vpc',
      eip_id: instance.eipAddress && instance.eipAddress.allocationId || '',
      status: instance.status || '',
      os_type: instance.OSType || '',
      os_name: instance.OSName || instance.OSNameEn || '',
      public_ips: unique([
        ...((instance.publicIpAddress || {}).ipAddress || []),
        instance.eipAddress && instance.eipAddress.ipAddress,
      ]),
      private_ips: unique([
        ...((instance.innerIpAddress || {}).ipAddress || []),
        ...((instance.vpcAttributes || {}).privateIpAddress || {}).ipAddress || [],
      ]),
      cpu_cores: Number(instance.cpu || 0),
      memory_gb: Number(instance.memory || 0) / 1024,
      bandwidth_mbps: Math.max(
        Number(instance.internetMaxBandwidthOut || 0),
        Number(instance.eipAddress && instance.eipAddress.bandwidth || 0)
      ),
      disk_gb: null,
      monthly_traffic_gb: null,
      instance_type: instance.instanceType || '',
      charge_type: instance.instanceChargeType || '',
      expired_time: instance.expiredTime || '',
    };
  }

  normalizeSwasInstance(instance, regionId, regionName = regionId) {
    const resourceSpec = instance.resourceSpec || {};
    const disks = Array.isArray(instance.disks) ? instance.disks : [];
    const networkAttributes = Array.isArray(instance.networkAttributes) ? instance.networkAttributes : [];
    const diskSize = disks.length
      ? disks.reduce((total, disk) => total + Number(disk.size || 0), 0)
      : Number(resourceSpec.diskSize || 0);
    return {
      source: 'swas',
      instance_id: instance.instanceId,
      created_time: instance.creationTime || '',
      name: instance.instanceName || instance.instanceId,
      region_id: instance.regionId || regionId,
      region_name: regionName || instance.regionId || regionId,
      status: instance.status || '',
      os_type: instance.image && instance.image.osType || '',
      os_name: instance.image && (instance.image.imageName || instance.image.osName) || '',
      public_ips: unique([instance.publicIpAddress]),
      private_ips: unique([instance.innerIpAddress]),
      cpu_cores: Number(resourceSpec.cpu || 0),
      memory_gb: Number(resourceSpec.memory || 0),
      bandwidth_mbps: Number(resourceSpec.bandwidth || (networkAttributes[0] && networkAttributes[0].peakBandwidth) || 0),
      disk_gb: diskSize || null,
      monthly_traffic_gb: Number(resourceSpec.flow || 0) || null,
      instance_type: instance.planId || '',
      charge_type: instance.chargeType || '',
      expired_time: instance.expiredTime || '',
    };
  }

  async getServerTraffic(accountId, options = {}, onProgress) {
    const requested = options.servers;
    if (!Array.isArray(requested) || !requested.length || requested.length > 20) {
      throw new AliyunServiceError('单次请选择 1–20 台服务器', 'InvalidTrafficServers');
    }
    if (requested.some(server => !server || !['ecs', 'swas'].includes(server.source) || typeof server.region_id !== 'string' || typeof server.instance_id !== 'string')) {
      throw new AliyunServiceError('服务器流量查询参数不正确', 'InvalidTrafficServers');
    }
    const history = options.history === true;
    const days = history ? 30 : 2;
    if (days === 30 && requested.length !== 1) {
      throw new AliyunServiceError('历史流量请逐台查询', 'InvalidTrafficServers');
    }
    const account = this.getAccount(accountId);
    const listed = await this.listServers(accountId);
    const available = new Map(listed.data.map(server => [serverTrafficKey(server), server]));
    const keys = unique(requested.map(server => serverTrafficKey(server)));
    if (keys.some(key => !available.has(key))) {
      throw new AliyunServiceError('服务器列表已变化，请刷新服务器后重试', 'TrafficServerNotFound');
    }
    const range = trafficRange(days);
    const now = Date.now();
    for (const [key, value] of serverTrafficCache) {
      if (now - value.time >= TRAFFIC_ANALYTICS_TTL * 1000) serverTrafficCache.delete(key);
    }
    const result = {};
    const pending = [];
    for (const key of keys) {
      const server = available.get(key);
      const cacheKey = `${accountId}:${key}:${range.today}:${history ? 'history' : 'summary-months'}`;
      const cached = options.force !== true && serverTrafficCache.get(cacheKey);
      if (cached) result[key] = cached.data;
      else pending.push({ server, key, cacheKey });
    }
    // ECS 按监控指标分批查询；轻量接口只支持单台实例。
    const groups = new Map();
    for (const item of pending) {
      const server = item.server;
      const groupKey = server.source === 'swas' ? item.key : server.eip_id ? 'eip' : server.network_type === 'classic' ? 'classic' : 'vpc';
      if (!groups.has(groupKey)) groups.set(groupKey, []);
      groups.get(groupKey).push(item);
    }
    await Promise.all([...groups.values()].map(async items => {
      const requestKey = `${accountId}:${range.today}:${history ? 'history' : 'summary-months'}:${items.map(item => item.key).sort().join(',')}`;
      let request = serverTrafficRequests.get(requestKey);
      if (!request) {
        const servers = items.map(item => item.server);
        request = (history ? this.fetchServerTraffic(account, servers, range) : this.fetchServerTrafficSummary(account, servers, range))
          .finally(() => serverTrafficRequests.delete(requestKey));
        serverTrafficRequests.set(requestKey, request);
      }
      const data = await request;
      for (const item of items) {
        result[item.key] = data[item.key];
        if (!data[item.key].errors.length) serverTrafficCache.set(item.cacheKey, { time: Date.now(), data: data[item.key] });
      }
      if (typeof onProgress === 'function') onProgress({ traffic: { ...result }, loading: true });
    }));
    return { traffic: result };
  }

  async fetchServerTrafficSummary(account, servers, range) {
    const monthRange = trafficMonthRange(range.end);
    // 月度使用 ECS 的小时采样、EIP 的五分钟采样和轻量的十五分钟采样。
    // 今日/昨日也按各监控指标支持的周期查询。
    const [daily, monthly] = await Promise.all([
      this.fetchServerTraffic(account, servers, range),
      this.fetchServerTraffic(account, servers, monthRange, servers[0].source === 'swas' ? 900 : servers[0].eip_id ? 300 : 3600),
    ]);
    return Object.fromEntries(servers.map(server => {
      const key = serverTrafficKey(server);
      return [key, {
        ...daily[key],
        ...summarizeTrafficMonths(monthly[key].days, monthRange),
        errors: [...daily[key].errors, ...monthly[key].errors.map(error => ({ ...error, message: `月度流量：${error.message}` }))],
      }];
    }));
  }

  async fetchServerTraffic(account, servers, range, period) {
    const first = servers[0];
    const isSwas = first.source === 'swas';
    const isEip = !isSwas && !!first.eip_id;
    const isClassic = !isSwas && first.network_type === 'classic';
    period = period ?? (isSwas ? 900 : 300);
    const client = isSwas ? this.createSwasClient(account, first.region_id) : this.createCmsClient(account);
    const metricNames = isSwas
      ? ['VPC_PUBLICIP_INTERNETIN_RATE', 'VPC_PUBLICIP_INTERNETOUT_RATE']
      : isEip ? ['net_rx.rate', 'net_tx.rate']
        : isClassic ? ['InternetInRate', 'InternetOutRate']
          : ['VPC_PublicIP_InternetInRate', 'VPC_PublicIP_InternetOutRate'];
    const responses = await Promise.allSettled(metricNames.map(metricName => this.readServerTrafficMetric(client, {
      metricName,
      namespace: isEip ? 'acs_vpc_eip' : 'acs_ecs_dashboard',
      dimensions: JSON.stringify(servers.map(server => ({ instanceId: isEip ? server.eip_id : server.instance_id }))),
      regionId: first.region_id,
      instanceId: first.instance_id,
      startTime: String(range.start),
      endTime: String(range.end),
      period: String(period),
      length: '1440',
    }, isSwas)));
    const errors = responses.flatMap((response, index) => {
      if (response.status === 'fulfilled') return [];
      const error = normalizeError(response.reason, 'server');
      const permission = isSwas ? 'swas-open:DescribeMonitorData' : 'cms:QueryMetricList';
      return [{ direction: index === 0 ? 'in' : 'out', message: error.status === 'permission_denied' ? `缺少流量监控读取权限，请授予 ${permission}` : error.message, code: error.code, request_id: error.requestId }];
    });
    return Object.fromEntries(servers.map(server => {
      const id = isEip ? server.eip_id : server.instance_id;
      const directions = responses.map(response => aggregateTraffic(response.status === 'fulfilled'
        ? response.value.points.filter(point => point && (isSwas || String(point.instanceId || point.InstanceId || '') === id))
        : [], range, response.status === 'fulfilled' ? response.value.period : period, 1 / 8));
      const days = combineTraffic(...directions);
      return [serverTrafficKey(server), {
        days,
        today: days[days.length - 1],
        yesterday: days[days.length - 2],
        update_time: Date.now(),
        data_time: Math.max(...days.map(day => day.data_time)),
        errors,
        source: isEip ? 'eip' : server.source,
        note: isEip ? '按当前绑定 EIP 的监控统计；换绑期间的流量可能不属于此服务器' : '',
      }];
    }));
  }

  async readServerTrafficMetric(client, params, isSwas) {
    const points = [];
    let period = Number(params.period);
    // CMS 和轻量接口的单次时间跨度均不得超过 31 天，每段独立分页。
    for (let start = Number(params.startTime); start < Number(params.endTime);) {
      const end = Math.min(start + 31 * 86400000, Number(params.endTime));
      let nextToken = '';
      const tokens = new Set();
      do {
        // 部分轻量地域接口不接受毫秒时间戳，使用秒精度的 UTC 日期格式。
        const requestParams = {
          ...params,
          startTime: isSwas ? isoTime(start) : String(start),
          endTime: isSwas ? isoTime(end) : String(end),
          nextToken: nextToken || undefined,
        };
        const rateKey = isSwas ? `swas:monitor:${params.regionId}` : 'cms:metric-list';
        const body = getBody(await runServerTrafficTask(() => this.request(() => paceRequest(rateKey, () => isSwas
          ? client.describeMonitorData(new Swas.DescribeMonitorDataRequest(requestParams))
          : client.describeMetricList(new Cms.DescribeMetricListRequest(requestParams)), isSwas ? 150 : 50), 'server', { retries: READ_RETRY_COUNT })));
        if (body.success === false || (body.code && String(body.code) !== '200')) {
          throw new AliyunServiceError(body.message || '服务器流量查询失败', body.code || 'ServerTrafficError', body.requestId || '');
        }
        let rows;
        try { rows = JSON.parse(body.datapoints || '[]'); } catch (_error) { rows = null; }
        if (!Array.isArray(rows)) throw new AliyunServiceError('服务器流量数据格式不正确', 'InvalidServerTrafficData', body.requestId || '');
        points.push(...rows);
        if (body.period) {
          const actualPeriod = Number(body.period);
          if (![60, 300, 900, 3600].includes(actualPeriod) || (points.length > rows.length && actualPeriod !== period)) {
            throw new AliyunServiceError('服务器监控统计周期不一致', 'InvalidServerTrafficPeriod', body.requestId || '');
          }
          period = actualPeriod;
        }
        nextToken = String(body.nextToken || '');
        if (nextToken && tokens.has(nextToken)) throw new AliyunServiceError('服务器流量分页游标重复，请重试', 'InvalidTrafficPagination');
        if (nextToken) tokens.add(nextToken);
      } while (nextToken);
      start = end;
    }
    return { points, period };
  }

  async getServerTrafficProfile(account, server) {
    const source = server.source === 'swas' ? 'swas' : server.eip_id ? 'eip' : 'ecs';
    const namespace = source === 'eip' ? 'acs_vpc_eip' : 'acs_ecs_dashboard';
    const metrics = source === 'swas' ? ['VPC_PUBLICIP_INTERNETIN_RATE', 'VPC_PUBLICIP_INTERNETOUT_RATE']
      : source === 'eip' ? ['net_rx.rate', 'net_tx.rate']
        : server.network_type === 'classic' ? ['InternetInRate', 'InternetOutRate']
          : ['VPC_PublicIP_InternetInRate', 'VPC_PublicIP_InternetOutRate'];
    const cacheKey = `${account.account_id}:${namespace}:${metrics.join(',')}`;
    const cached = serverTrafficProfiles.get(cacheKey);
    if (cached && Date.now() - cached.time < (cached.data.note ? 60000 : REGION_TTL * 1000)) return cached.data;
    const profile = { source, namespace, metrics, periods: source === 'swas' ? [60, 300, 900] : source === 'eip' ? [60, 300] : [60, 300, 3600], bytes_per_unit: 1 / 8, note: '' };
    if (source !== 'swas') {
      let definitions;
      try {
        const client = this.createCmsClient(account);
        definitions = await Promise.all(metrics.map(async metricName => {
          const body = getBody(await this.request(() => client.describeMetricMetaList(new Cms.DescribeMetricMetaListRequest({ namespace, metricName, pageNumber: 1, pageSize: 100 })), 'server', { retries: READ_RETRY_COUNT }));
          if (body.success === false) throw new Error('MetricMetadataUnavailable');
          const definition = ((body.resources || {}).resource || []).find(item => item.metricName === metricName && item.namespace === namespace);
          if (!definition) throw new Error('MetricMetadataUnavailable');
          return definition;
        }));
      } catch (_error) {
        profile.note = '监控项定义暂时无法读取，使用已核对的查询周期';
      }
      if (definitions) {
        const periods = definitions.map(item => String(item.periods || '').split(',').map(Number));
        profile.periods = [60, 300, 900, 3600].filter(value => periods.every(list => list.includes(value)));
        if (!profile.periods.length) throw new AliyunServiceError('当前监控指标没有共同支持的查询周期', 'InvalidServerTrafficPeriod');
        const factors = definitions.map(item => {
          const unit = String(item.unit || '');
          if (/^bytes?\/s$/i.test(unit) || unit === 'Bps') return 1;
          if (/^bits?\/s$/i.test(unit) || unit === 'bps') return 1 / 8;
          throw new AliyunServiceError(`当前监控指标单位不受支持：${unit}`, 'InvalidServerTrafficUnit');
        });
        if (factors[0] !== factors[1]) throw new AliyunServiceError('当前出入站监控指标单位不一致', 'InvalidServerTrafficUnit');
        profile.bytes_per_unit = factors[0];
      }
    }
    serverTrafficProfiles.set(cacheKey, { time: Date.now(), data: profile });
    return profile;
  }

  async fetchServerTrafficTrend(account, server, options = {}) {
    const profile = await this.getServerTrafficProfile(account, server);
    let range;
    try { range = normalizeTrendRange(options, profile); }
    catch (error) { throw new AliyunServiceError(error.message, error.code || 'InvalidTrafficRange'); }
    const key = `${account.account_id}:trend:${serverTrafficKey(server)}:${server.eip_id || ''}:${profile.metrics.join(',')}:${JSON.stringify(range)}:${profile.bytes_per_unit}`;
    const cached = options.force !== true && serverTrafficCache.get(key);
    if (cached && Date.now() - cached.time < TRAFFIC_ANALYTICS_TTL * 1000) return { ...cached.data, cached: true };
    const pending = serverTrafficRequests.get(key);
    if (pending) return pending;
    const request = this.queryServerTrafficTrend(account, server, profile, range).then(data => {
      if (!data.errors.length) {
        while (serverTrafficCache.size >= 100) serverTrafficCache.delete(serverTrafficCache.keys().next().value);
        serverTrafficCache.set(key, { time: Date.now(), data });
      }
      return data;
    }).finally(() => serverTrafficRequests.delete(key));
    serverTrafficRequests.set(key, request);
    return request;
  }

  async queryServerTrafficTrend(account, server, profile, range) {
    const isSwas = profile.source === 'swas';
    const id = profile.source === 'eip' ? server.eip_id : server.instance_id;
    const client = isSwas ? this.createSwasClient(account, server.region_id) : this.createCmsClient(account);
    const errors = [];
    const read = async (window, compared) => {
      const results = await Promise.allSettled(profile.metrics.map(metricName => this.readServerTrafficMetric(client, {
        namespace: profile.namespace, metricName,
        dimensions: JSON.stringify([{ instanceId: id }]),
        regionId: server.region_id, instanceId: server.instance_id,
        startTime: String(window.start), endTime: String(window.end),
        period: String(range.period), length: '1440',
      }, isSwas)));
      return results.map((result, index) => {
        if (result.status === 'rejected') {
          const error = normalizeError(result.reason, 'server');
          errors.push({ comparison: compared, direction: index === 0 ? 'in' : 'out', message: error.status === 'permission_denied'
            ? `缺少监控读取权限，请授予 ${isSwas ? 'swas-open:DescribeMonitorData' : 'cms:QueryMetricList'}` : error.message,
          code: error.code, request_id: error.requestId });
          return [];
        }
        if (result.value.period !== range.period) throw new AliyunServiceError('接口返回的采样周期与所选周期不一致，请切换粒度后重试', 'InvalidServerTrafficPeriod');
        return result.value.points.filter(point => point && typeof point === 'object' && (isSwas || String(point.instanceId || point.InstanceId || '') === id));
      });
    };
    const [current, previous] = await Promise.all([read(range, false), range.comparison ? read(range.comparison, true) : null]);
    const data = buildTrend(current, previous, range, profile.bytes_per_unit);
    const notes = [profile.note, profile.source === 'eip' ? '按当前绑定 EIP 的监控统计，换绑期间的流量可能不属于此服务器' : ''].filter(Boolean);
    const created = Date.parse(server.created_time || '');
    if (data.comparison && Number.isFinite(created) && range.comparison.end <= created) notes.push('对比时段早于服务器创建时间，暂无历史监控数据');
    if (data.comparison && !data.aligned && !notes.some(note => note.includes('创建'))) notes.push('有时段缺少可对齐的监控数据，暂不计算变化比例');
    return {
      ...data, errors, notes, source: profile.source, cached: false, update_time: Date.now(),
      capabilities: { periods: profile.periods, intervals: [...new Set([...profile.periods, 3600, 86400])].sort((a, b) => a - b), history_days: range.history_days },
    };
  }

  async getServerTrafficTrend(accountId, options = {}) {
    const requested = options.server;
    if (!requested || !['ecs', 'swas'].includes(requested.source) || typeof requested.region_id !== 'string' || typeof requested.instance_id !== 'string') {
      throw new AliyunServiceError('服务器流量查询参数不正确', 'InvalidTrafficServers');
    }
    const account = this.getAccount(accountId);
    const listed = await this.listServers(accountId);
    const server = listed.data.find(item => serverTrafficKey(item) === serverTrafficKey(requested));
    if (!server) throw new AliyunServiceError('服务器列表已变化，请刷新后重试', 'TrafficServerNotFound');
    return this.fetchServerTrafficTrend(account, server, options);
  }

  async getEcsDiskTotals(clients, regionId) {
    const totals = new Map();
    let page = 1;
    let total = 0;
    let loaded = 0;
    do {
      const body = getBody(await this.request(() => paceRequest(`ecs:disks:${regionId}`, () => clients.ecs.describeDisks(new Ecs.DescribeDisksRequest({
        regionId,
        pageNumber: page,
        pageSize: 100,
      }))), 'server', { retries: READ_RETRY_COUNT }));
      const disks = ((body.disks || {}).disk || []);
      disks.forEach(disk => {
        if (!disk.instanceId) return;
        totals.set(disk.instanceId, (totals.get(disk.instanceId) || 0) + Number(disk.size || 0));
      });
      loaded += disks.length;
      total = Number(body.totalCount || 0);
      page += 1;
    } while (loaded < total);
    return totals;
  }

  async fetchRegionInstances(account, source, region, onProgress) {
    const clients = source === 'ecs' ? this.createClients(account, region.region_id) : null;
    const swas = source === 'swas'
      ? this.createSwasClient(account, region.region_id, region.endpoint)
      : null;
    const items = [];
    const failures = [];
    let page = 1;
    let total = 0;
    do {
      let body;
      if (source === 'ecs') {
        body = getBody(await this.request(() => paceRequest(instanceQuotaKey(account, source, region.region_id), () => clients.ecs.describeInstances(new Ecs.DescribeInstancesRequest({
          regionId: region.region_id,
          pageNumber: page,
          pageSize: 100,
        }))), 'server', { retries: READ_RETRY_COUNT }));
        items.push(...(((body.instances || {}).instance || []).map(item => this.normalizeEcsInstance(item, region.region_id, region.name))));
      } else {
        body = getBody(await this.request(() => paceRequest(instanceQuotaKey(account, source, region.region_id), () => swas.listInstances(new Swas.ListInstancesRequest({
          regionId: region.region_id,
          pageNumber: page,
          pageSize: 100,
        }))), 'server', { retries: READ_RETRY_COUNT }));
        items.push(...((body.instances || []).map(item => this.normalizeSwasInstance(item, region.region_id, region.name))));
      }
      total = Number(body.totalCount || 0);
      page += 1;
      if (typeof onProgress === 'function' && items.length) onProgress(items.map(item => ({ ...item, disk_pending: source === 'ecs' })));
    } while (items.length < total);
    if (source === 'ecs' && items.length) {
      try {
        const diskTotals = await this.getEcsDiskTotals(clients, region.region_id);
        items.forEach(item => {
          item.disk_gb = diskTotals.has(item.instance_id) ? diskTotals.get(item.instance_id) : null;
        });
      } catch (error) {
        const normalized = normalizeError(error, 'server');
        failures.push({
          source: 'ecs-disk',
          region_id: region.region_id,
          errorCode: normalized.code,
          message: `磁盘配置获取失败：${normalized.message}`,
          requestId: normalized.requestId,
          detail: normalized.detail,
        });
      }
    }
    return { items, failures };
  }

  async listServers(accountId, force = false, onProgress) {
    const id = Number(accountId) || 0;
    const existing = serverListRequests.get(id);
    if (existing && force && !existing.force) {
      try { await existing.promise; } catch (_) {}
      return this.listServers(id, true, onProgress);
    }
    if (existing) {
      if (typeof onProgress === 'function') {
        existing.listeners.add(onProgress);
        if (existing.latest) { try { onProgress(existing.latest); } catch (_) {} }
      }
      try { return await existing.promise; }
      finally { if (typeof onProgress === 'function') existing.listeners.delete(onProgress); }
    }
    const entry = { force, listeners: new Set(), latest: null, promise: null };
    if (typeof onProgress === 'function') entry.listeners.add(onProgress);
    const notify = data => {
      if (serverListRequests.get(id) !== entry) return;
      entry.latest = data;
      for (const listener of entry.listeners) {
        try { listener(data); } catch (_) {}
      }
    };
    entry.promise = Promise.resolve().then(() => this.listServersNow(id, force, notify, entry)).then(data => {
      if (serverListRequests.get(id) !== entry) throw new AliyunServiceError('服务器数据已变化，请重新刷新', 'ServerListInvalidated');
      return data;
    }).finally(() => {
      if (serverListRequests.get(id) === entry) serverListRequests.delete(id);
    });
    serverListRequests.set(id, entry);
    return entry.promise;
  }

  async listServersNow(accountId, force = false, onProgress, entry) {
    const cacheKey = `servers:${accountId}`;
    const cached = listCache.get(cacheKey);
    const now = Math.floor(Date.now() / 1000);
    if (!force && cached && now - cached.time < SUMMARY_TTL) {
      const status = cached.data.partial ? 'partial' : 'active';
      if (cached.data.count_complete) this.updateResourceCount(accountId, 'server_count', cached.data.data.length, status);
      else this.updateResourceStatus(accountId, 'server', status);
      return { ...cached.data, cached: true };
    }
    if (!force && cached) onProgress({ ...cached.data, stale: true, loading: true });
    const account = this.getAccount(accountId);
    const sourceResults = await Promise.allSettled(['ecs', 'swas'].map(async source => ({
      source,
      regions: await this.getRegions(account, source),
    })));
    const tasks = [];
    const failures = [];
    let successfulQueries = 0;
    sourceResults.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        const allRegions = result.value.regions;
        const now = Math.floor(Date.now() / 1000);
        const regionStats = allRegions.map(region => resourceRegionCache.get(
          `${account.account_id}:${result.value.source}:${region.region_id}`
        ));
        const hasFreshRegionStats = !force && regionStats.length === allRegions.length &&
          regionStats.every(item => item && now - item.time < SUMMARY_TTL);
        const targetRegions = hasFreshRegionStats
          ? allRegions.filter((_region, regionIndex) => regionStats[regionIndex].count > 0)
          : allRegions;
        if (!targetRegions.length) successfulQueries += 1;
        targetRegions.forEach(region => tasks.push({ source: result.value.source, region }));
      } else {
        const error = normalizeError(result.reason, 'server');
        failures.push({ source: index === 0 ? 'ecs' : 'swas', region_id: '', errorCode: error.code, message: error.message, requestId: error.requestId, detail: error.detail });
      }
    });

    const taskResults = new Array(tasks.length);
    let finished = 0;
    const publishProgress = () => onProgress({ data: taskResults.filter(Boolean).flat().map(item => ({ ...item })), completed: finished, total: tasks.length, partial: failures.length > 0, loading: true });
    await mapLimit(tasks, SERVER_REGION_CONCURRENCY, async (task, index) => {
      try {
        const result = await runServerDiscoveryTask(() => this.fetchRegionInstances(account, task.source, task.region, items => {
          taskResults[index] = items;
          publishProgress();
        }), true);
        if (serverListRequests.get(accountId) === entry) resourceRegionCache.set(`${account.account_id}:${task.source}:${task.region.region_id}`, {
          time: Math.floor(Date.now() / 1000), count: result.items.length,
        });
        successfulQueries += 1;
        failures.push(...result.failures);
        taskResults[index] = result.items;
      } catch (error) {
        if (serverListRequests.get(accountId) === entry) resourceRegionCache.delete(`${account.account_id}:${task.source}:${task.region.region_id}`);
        const normalized = normalizeError(error, 'server');
        failures.push({ source: task.source, region_id: task.region.region_id, errorCode: normalized.code, message: normalized.message, requestId: normalized.requestId, detail: normalized.detail });
        taskResults[index] = [];
      }
      finished += 1;
      publishProgress();
    });
    const data = {
      data: taskResults.flat(),
      partial: failures.length > 0,
      count_complete: failures.every(item => item.source === 'ecs-disk'),
      failures,
      refresh_time: now,
    };
    if (!successfulQueries && failures.length) {
      const firstFailure = failures[0];
      const error = new AliyunServiceError(firstFailure.message, firstFailure.errorCode, firstFailure.requestId, firstFailure.detail);
      error.service = 'server';
      if (serverListRequests.get(accountId) === entry) this.updateResourceStatus(accountId, 'server', error.status);
      throw error;
    }
    if (serverListRequests.get(accountId) === entry) {
      listCache.set(cacheKey, { time: now, data });
      const status = data.partial ? 'partial' : 'active';
      if (data.count_complete) this.updateResourceCount(accountId, 'server_count', data.data.length, status);
      else this.updateResourceStatus(accountId, 'server', status);
    }
    return data;
  }

  async listDomains(accountId, options = {}, onProgress) {
    const account = this.getAccount(accountId);
    const { dns } = this.createClients(account);
    const registrationRequest = this.getRegisteredDomainMap(account, options.force === true).catch(() => new Map());
    const response = await this.request(() => dns.describeDomains(new AliDns.DescribeDomainsRequest({
      pageNumber: Math.max(1, Number(options.page) || 1),
      pageSize: Math.min(100, Math.max(1, Number(options.page_size) || 50)),
      keyWord: String(options.keyword || ''),
      searchMode: 'LIKE',
      lang: 'zh',
    })), 'domain');
    const body = getBody(response);
    const makeResult = registrationMap => ({
      data: ((body.domains || {}).domain || []).map(item => {
        const registration = registrationMap.get(String(item.domainName || '').toLowerCase()) || {};
        return {
          domain_id: item.domainId,
          domain_name: item.domainName,
          group_name: item.groupName || '',
          record_count: Number(item.recordCount || 0),
          version_name: item.versionName || '',
          instance_end_time: item.instanceEndTime || '',
          instance_expired: !!item.instanceExpired,
          expiration_date: registration.expiration_date || '',
          expiration_days: Number.isFinite(registration.expiration_days) ? registration.expiration_days : null,
        };
      }),
      total: Number(body.totalCount || 0),
      page: Number(body.pageNumber || options.page || 1),
      page_size: Number(body.pageSize || options.page_size || 50),
      requestId: body.requestId || '',
    });
    if (typeof onProgress === 'function') {
      const preliminary = makeResult(new Map());
      preliminary.data.forEach(domain => { domain.expiration_pending = true; });
      onProgress({ ...preliminary, loading: true });
    }
    const result = makeResult(await registrationRequest);
    if (!String(options.keyword || '').trim()) this.updateResourceCount(accountId, 'domain_count', result.total);
    return result;
  }

  async getRegisteredDomainMap(account, force = false) {
    const cacheKey = `registered-domains:${account.account_id}`;
    const cached = listCache.get(cacheKey);
    const now = Math.floor(Date.now() / 1000);
    if (!force && cached && now - cached.time < SUMMARY_TTL) return cached.data;
    const existing = registeredDomainRequests.get(cacheKey);
    if (existing) {
      if (!force || existing.force) return existing.promise;
      try { await existing.promise; } catch (_) {}
      return this.getRegisteredDomainMap(account, true);
    }
    const entry = { force, promise: null };
    entry.promise = this.fetchRegisteredDomainMap(account).then(data => {
      if (registeredDomainRequests.get(cacheKey) === entry) listCache.set(cacheKey, { time: Math.floor(Date.now() / 1000), data });
      return data;
    }).finally(() => { if (registeredDomainRequests.get(cacheKey) === entry) registeredDomainRequests.delete(cacheKey); });
    registeredDomainRequests.set(cacheKey, entry);
    return entry.promise;
  }

  async fetchRegisteredDomainMap(account) {
    const result = new Map();
    const { domain } = this.createClients(account);
    for (let pageNum = 1; pageNum <= 100; pageNum++) {
      const body = getBody(await this.request(() => domain.queryDomainList(new Domain.QueryDomainListRequest({
        pageNum,
        pageSize: 100,
        lang: 'zh',
        orderKeyType: 'ExpirationDate',
        orderByType: 'ASC',
      })), 'domain'));
      const domains = ((body.data || {}).domain || []);
      domains.forEach(item => {
        const name = String(item.domainName || '').trim().toLowerCase();
        if (!name) return;
        result.set(name, {
          expiration_date: item.expirationDate || (item.expirationDateLong ? new Date(Number(item.expirationDateLong)).toISOString() : ''),
          expiration_days: Number(item.expirationCurrDateDiff),
        });
      });
      if (!body.nextPage || !domains.length) break;
    }
    return result;
  }

  async getDomainInfo(accountId, domainName) {
    const normalizedDomainName = String(domainName || '').trim().toLowerCase();
    if (!normalizedDomainName) throw new AliyunServiceError('请选择域名', 'DomainRequired');
    const account = this.getAccount(accountId);
    const { dns, esa } = this.createClients(account);
    const [dnsResponse, esaResponse] = await Promise.all([
      this.request(() => dns.describeDomainNs(new AliDns.DescribeDomainNsRequest({
        domainName: normalizedDomainName,
        lang: 'zh',
      })), 'domain'),
      this.request(() => esa.listSites(new Esa.ListSitesRequest({
        pageNumber: 1,
        pageSize: 500,
        siteName: normalizedDomainName,
        siteSearchType: 'fuzzy',
      })), 'esa').catch(() => null),
    ]);
    const dnsBody = getBody(dnsResponse);
    const dnsServers = normalizeNameServers((dnsBody.dnsServers || {}).dnsServer || []);
    const esaSites = getBody(esaResponse).sites || [];
    const esaSite = esaSites.find(item => String(item.siteName || '').trim().toLowerCase() === normalizedDomainName);
    const esaInCurrentAccount = !!(esaSite && esaSite.siteId);
    const esaNameServers = normalizeNameServers(esaSite && esaSite.nameServerList);
    const isEsaDns = dnsServers.length > 0 && (
      dnsServers.every(isEsaNameServer)
      || (!!esaSite
        && String(esaSite.accessType || '').toUpperCase() === 'NS'
        && esaNameServers.length > 0
        && esaNameServers.every(item => dnsServers.includes(item)))
    );
    const provider = isEsaDns
      ? 'esa'
      : dnsServers.length && dnsServers.every(isAliDnsNameServer)
        ? 'alidns'
        : dnsServers.length ? 'external' : 'unknown';

    return {
      domain_name: dnsBody.domainName || normalizedDomainName,
      dns_servers: dnsServers,
      dns_provider: provider,
      esa_in_current_account: isEsaDns && esaInCurrentAccount,
      esa_site_id: isEsaDns && esaInCurrentAccount ? String(esaSite.siteId) : '',
      esa_site_name: isEsaDns && esaInCurrentAccount ? esaSite.siteName || '' : '',
      requestId: dnsBody.requestId || '',
    };
  }

  async listEsaSites(accountId, options = {}) {
    const account = this.getAccount(accountId);
    const { esa } = this.createClients(account);
    const keyword = String(options.keyword || '').trim();
    const request = {
      pageNumber: Math.max(1, Number(options.page) || 1),
      pageSize: Math.min(500, Math.max(1, Number(options.page_size) || 50)),
    };
    if (keyword) {
      request.siteName = keyword;
      request.siteSearchType = 'fuzzy';
    }
    if (options.status && options.status !== 'all') request.status = String(options.status);
    const body = getBody(await this.request(() => esa.listSites(new Esa.ListSitesRequest(request)), 'esa'));
    const result = {
      data: (body.sites || []).map(item => ({
        site_id: String(item.siteId || ''),
        site_name: item.siteName || '',
        access_type: item.accessType || '',
        coverage: item.coverage || '',
        status: item.status || '',
        cname_zone: item.cnameZone || '',
        name_servers: item.nameServerList || '',
        plan_name: item.planName || '',
        plan_spec_name: item.planSpecName || '',
        offline_reason: item.offlineReason || '',
        create_time: item.createTime || '',
        update_time: item.updateTime || '',
      })),
      total: Number(body.totalCount || 0),
      page: Number(body.pageNumber || request.pageNumber),
      page_size: Number(body.pageSize || request.pageSize),
      requestId: body.requestId || '',
    };
    if (!keyword && (!options.status || options.status === 'all')) this.updateResourceCount(accountId, 'esa_count', result.total);
    return result;
  }

  normalizeEsaSiteId(siteId) {
    const value = Number(siteId);
    if (!Number.isFinite(value) || value <= 0) {
      throw new AliyunServiceError('ESA 站点 ID 不正确', 'InvalidEsaSiteId');
    }
    return value;
  }

  async getEsaRecordQuota(accountId, siteId) {
    try {
      const { esa } = this.createClients(this.getAccount(accountId));
      const body = getBody(await this.request(() => esa.listInstanceQuotas(new Esa.ListInstanceQuotasRequest({
        siteId: this.normalizeEsaSiteId(siteId), quotaNames: 'recordCount',
      })), 'esa'));
      const quota = (body.quotas || []).find(item => item.quotaName === 'recordCount');
      const value = String(quota?.quotaValue ?? '').trim();
      const limit = Number(value);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(limit) || quota.quotaValueType && quota.quotaValueType !== 'num') {
        throw new AliyunServiceError('未取得有效的解析记录上限，请刷新重试', 'UnknownRecordQuota', body.requestId);
      }
      return { status: 'known', limit, requestId: body.requestId || '' };
    } catch (error) {
      const normalized = normalizeError(error, 'esa');
      return { status: 'unknown', limit: null, error: normalized.message, errorCode: normalized.code, requestId: normalized.requestId || '' };
    }
  }

  async getEsaSiteDetail(accountId, siteId) {
    const account = this.getAccount(accountId);
    const { esa } = this.createClients(account);
    const [response, recordQuota] = await Promise.all([
      this.request(() => esa.getSite(new Esa.GetSiteRequest({ siteId: this.normalizeEsaSiteId(siteId) })), 'esa'),
      this.getEsaRecordQuota(accountId, siteId),
    ]);
    const body = getBody(response);
    const site = body.siteModel || {};
    return {
      site_id: String(site.siteId || siteId),
      site_name: site.siteName || '',
      access_type: site.accessType || '',
      coverage: site.coverage || '',
      status: site.status || '',
      cname_zone: site.cnameZone || '',
      name_servers: normalizeNameServers(site.nameServerList),
      plan_name: site.planName || '',
      plan_spec_name: site.planSpecName || '',
      record_quota: recordQuota,
      instance_id: site.instanceId || '',
      resource_group_id: site.resourceGroupId || '',
      offline_reason: site.offlineReason || '',
      verify_code: site.verifyCode || '',
      version_management: !!site.versionManagement,
      create_time: site.createTime || '',
      update_time: site.updateTime || '',
      requestId: body.requestId || '',
    };
  }

  clearRecordSearchCache(accountId) {
    const prefix = `record-search:${accountId}:`;
    for (const map of [listCache, recordSearchRequests]) {
      for (const key of map.keys()) if (key.startsWith(prefix)) map.delete(key);
    }
  }

  async cachedRecordSearch(cacheKey, loader, force = false) {
    const now = Math.floor(Date.now() / 1000);
    for (const [key, value] of listCache) {
      if (key.startsWith('record-search:') && now - value.time >= RECORD_SEARCH_TTL) listCache.delete(key);
    }
    if (force) { listCache.delete(cacheKey); recordSearchRequests.delete(cacheKey); }
    const cached = listCache.get(cacheKey);
    if (cached) return cached.data;
    if (recordSearchRequests.has(cacheKey)) return recordSearchRequests.get(cacheKey);
    const request = Promise.resolve().then(loader).then(data => {
      if (recordSearchRequests.get(cacheKey) === request) listCache.set(cacheKey, { time: Math.floor(Date.now() / 1000), data });
      return data;
    }).finally(() => {
      if (recordSearchRequests.get(cacheKey) === request) recordSearchRequests.delete(cacheKey);
    });
    recordSearchRequests.set(cacheKey, request);
    return request;
  }

  async listEsaRecords(accountId, options = {}) {
    const account = this.getAccount(accountId);
    const keyword = String(options.keyword || '').trim().toLowerCase();
    if (options.force === true && !keyword) this.clearRecordSearchCache(accountId);
    if (keyword) {
      const siteId = this.normalizeEsaSiteId(options.site_id);
      // ESA ListRecords 不支持按记录值查询，先取齐站点记录再筛选、分页。
      const result = await this.cachedRecordSearch(`record-search:${accountId}:esa:${siteId}`, () => collectRecordPages(page => this.listEsaRecords(accountId, { site_id: siteId, page, page_size: 500 })), options.force === true);
      return { ...recordSearchPage(result, options, keyword), site_total: result.data.length };
    }
    const { esa } = this.createClients(account);
    const request = {
      siteId: this.normalizeEsaSiteId(options.site_id),
      pageNumber: Math.max(1, Number(options.page) || 1),
      pageSize: Math.min(500, Math.max(1, Number(options.page_size) || 20)),
    };
    if (options.type && options.type !== 'all') request.type = String(options.type);
    const body = getBody(await this.request(() => esa.listRecords(new Esa.ListRecordsRequest(request)), 'esa'));
    // 套餐用量按整个站点统计，不使用搜索或类型筛选后的条数。
    let siteTotal = Number.isSafeInteger(body.totalCount) && body.totalCount >= 0 ? body.totalCount : null;
    let siteTotalError = '';
    if (request.type) {
      try {
        const countBody = getBody(await this.request(() => esa.listRecords(new Esa.ListRecordsRequest({ siteId: request.siteId, pageNumber: 1, pageSize: 1 })), 'esa'));
        siteTotal = Number.isSafeInteger(countBody.totalCount) && countBody.totalCount >= 0 ? countBody.totalCount : null;
      } catch (error) { siteTotal = null; siteTotalError = normalizeError(error, 'esa').message; }
    }
    if (siteTotal === null && !siteTotalError) siteTotalError = '未取得有效的站点记录总数，请刷新重试';
    return {
      data: (body.records || []).map(item => ({
        record_id: String(item.recordId || ''),
        record_name: item.recordName || '',
        type: item.recordType || '',
        value: item.data && item.data.value || '',
        priority: Number(item.data && item.data.priority || 0),
        weight: Number(item.data && item.data.weight || 0),
        port: Number(item.data && item.data.port || 0),
        flag: Number(item.data && item.data.flag || 0),
        tag: item.data && item.data.tag || '',
        ttl: Number(item.ttl || 0),
        proxied: !!item.proxied,
        record_cname: item.recordCname || '',
        source_type: item.recordSourceType || '',
        host_policy: item.hostPolicy || '',
        http_ports: item.httpPorts || '',
        https_ports: item.httpsPorts || '',
        comment: item.comment || '',
        update_time: item.updateTime || item.createTime || '',
        record_data: item.data || {},
      })),
      total: Number(body.totalCount || 0),
      site_total: siteTotal,
      site_total_error: siteTotalError,
      page: Number(body.pageNumber || request.pageNumber),
      page_size: Number(body.pageSize || request.pageSize),
      requestId: body.requestId || '',
    };
  }

  async getRecordCheckSnapshot(accountId, options = {}, onPage = () => {}) {
    if (!['dns', 'esa'].includes(options.provider)) throw new AliyunServiceError('解析检测类型不正确', 'InvalidRecordProvider');
    const query = options.provider === 'esa'
      ? { site_id: this.normalizeEsaSiteId(options.site_id) }
      : { domain_name: String(options.domain_name || '').trim() };
    const result = await collectRecordPages(async page => {
      onPage();
      const response = await (options.provider === 'esa' ? this.listEsaRecords(accountId, { ...query, page, page_size: 500 }) : this.listRecords(accountId, { ...query, page, page_size: 500 }));
      if (response.total > 10000) throw new AliyunServiceError('单次最多检测 10000 条解析记录', 'TooManyCheckRecords');
      onPage({ loaded: Math.min(page * 500, response.total), total: response.total });
      return response;
    });
    return result.data;
  }

  async getEsaRecordExport(accountId, options = {}) {
    const siteId = this.normalizeEsaSiteId(options.site_id);
    const selectedIds = options.record_ids === undefined ? null : unique(options.record_ids.map(String));
    if (selectedIds && (!selectedIds.length || selectedIds.some(id => !/^\d+$/.test(id)))) {
      throw new AliyunServiceError('请选择要导出的解析记录', 'InvalidExportSelection');
    }
    const records = new Map();
    let total;
    for (let page = 1; ; page += 1) {
      const result = await this.listEsaRecords(accountId, {
        site_id: siteId, page, page_size: 500,
        keyword: selectedIds ? '' : options.keyword,
        type: selectedIds ? 'all' : options.type,
      });
      if (total === undefined) total = result.total;
      if (total !== result.total || (records.size < total && !result.data.length)) {
        throw new AliyunServiceError('解析记录在导出期间发生变化，请刷新后重新导出', 'ExportRecordsChanged');
      }
      for (const record of result.data) {
        if (!record.record_id || records.has(record.record_id)) {
          throw new AliyunServiceError('导出记录出现重复或缺少记录 ID，请刷新后重试', 'ExportRecordsChanged');
        }
        records.set(record.record_id, record);
      }
      if (records.size >= total) break;
    }
    if (records.size !== total) throw new AliyunServiceError('解析记录数量发生变化，请刷新后重新导出', 'ExportRecordsChanged');
    const data = selectedIds ? selectedIds.map(id => records.get(id)) : [...records.values()];
    if (data.some(record => !record)) throw new AliyunServiceError('勾选的记录已被删除，请刷新后重新选择', 'ExportRecordsChanged');
    if (!data.length) throw new AliyunServiceError('当前筛选条件下没有可导出的记录', 'EmptyExport');
    return data;
  }

  normalizeEsaRecordData(data, currentData = {}) {
    const type = String(data.type || '').trim().toUpperCase();
    const supportedTypes = ['A/AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SRV', 'CAA', 'URI'];
    if (!supportedTypes.includes(type)) throw new AliyunServiceError('当前记录类型暂不支持在客户端编辑', 'UnsupportedRecordType');
    let value = String(data.value || '').replace(/\s+/g, '');
    if (['CNAME', 'NS', 'MX', 'SRV'].includes(type)) value = value.toLowerCase();
    if (!value) throw new AliyunServiceError('记录值不能为空', 'RecordValueRequired');
    const result = { ...currentData, value };
    const setInteger = (field, min, max, required = false) => {
      if (!required && (data[field] === '' || data[field] === undefined || data[field] === null)) return;
      const value = Number(data[field]);
      if (!Number.isInteger(value) || value < min || value > max) {
        throw new AliyunServiceError(`${field} 必须是 ${min} 到 ${max} 之间的整数`, 'InvalidRecordData');
      }
      result[field] = value;
    };
    if (type === 'MX') setInteger('priority', 0, 65535, true);
    if (type === 'SRV' || type === 'URI') {
      setInteger('priority', 0, 65535, true);
      setInteger('weight', 0, 65535, true);
    }
    if (type === 'SRV') setInteger('port', 0, 65535, true);
    if (type === 'CAA') {
      setInteger('flag', 0, 255, true);
      const tag = String(data.tag || '').trim();
      if (!['issue', 'issuewild', 'iodef'].includes(tag)) throw new AliyunServiceError('CAA 标签不正确', 'InvalidRecordData');
      result.tag = tag;
    }
    return result;
  }

  normalizeEsaRecordOptions(data, currentRecord = {}) {
    const type = String(data.type || currentRecord.recordType || '').trim().toUpperCase();
    const currentType = String(currentRecord.recordType || '').trim().toUpperCase();
    const ttl = Number(data.ttl === undefined ? currentRecord.ttl : data.ttl);
    if (!Number.isInteger(ttl) || (ttl !== 1 && (ttl < 30 || ttl > 86400))) {
      throw new AliyunServiceError('TTL 必须为 1，或 30 到 86400 之间的整数', 'InvalidTtl');
    }
    const canProxy = ['A/AAAA', 'CNAME'].includes(type);
    const proxied = canProxy && data.proxied === true;
    return {
      type,
      data: this.normalizeEsaRecordData({ ...data, type }, type === currentType ? currentRecord.data || {} : {}),
      ttl,
      proxied,
      sourceType: type === 'CNAME' && (proxied || data.dns_only !== true) ? String(data.source_type || currentRecord.recordSourceType || 'Domain') : undefined,
      hostPolicy: type === 'CNAME' && (proxied || data.dns_only !== true) ? String(data.host_policy || currentRecord.hostPolicy || 'follow_hostname') : undefined,
      httpPorts: currentRecord.httpPorts,
      httpsPorts: currentRecord.httpsPorts,
      bizName: proxied ? String(data.biz_name || currentRecord.bizName || 'web') : undefined,
      comment: String(data.comment === undefined ? currentRecord.comment || '' : data.comment).trim().slice(0, 100),
      authConf: currentRecord.authConf,
    };
  }

  async getEsaRecord(account, recordId) {
    const { esa } = this.createClients(account);
    const id = Number(recordId);
    if (!Number.isSafeInteger(id) || id <= 0) throw new AliyunServiceError('ESA 解析记录 ID 不正确', 'InvalidRecordId');
    const body = getBody(await this.request(() => esa.getRecord(new Esa.GetRecordRequest({ recordId: id })), 'esa'));
    const record = body.recordModel || {};
    if (!record.recordId) throw new AliyunServiceError('ESA 解析记录不存在', 'RecordNotFound', body.requestId);
    return { esa, record, requestId: body.requestId || '' };
  }

  async addEsaRecord(accountId, data) {
    const account = this.getAccount(accountId);
    const { esa } = this.createClients(account);
    const siteId = this.normalizeEsaSiteId(data.site_id);
    const siteName = String(data.site_name || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
    let recordName = String(data.record_name || '').replace(/\s+/g, '').toLowerCase().replace(/\.$/, '');
    if (siteName && recordName === '@') recordName = siteName;
    else if (siteName && recordName !== siteName && !recordName.endsWith(`.${siteName}`)) recordName = `${recordName}.${siteName}`;
    if (!recordName) throw new AliyunServiceError('主机记录不能为空', 'RecordNameRequired');
    const request = this.normalizeEsaRecordOptions(data);
    delete request.authConf;
    const body = getBody(await this.request(() => esa.createRecord(new Esa.CreateRecordRequest({ siteId, recordName, ...request })), 'esa'));
    this.clearResourceCache(accountId, 'esa');
    return { record_id: String(body.recordId || ''), requestId: body.requestId || '' };
  }

  async updateEsaRecord(accountId, data) {
    const account = this.getAccount(accountId);
    const { esa, record } = await this.getEsaRecord(account, data.record_id);
    const request = this.normalizeEsaRecordOptions(data, record);
    const body = getBody(await this.request(() => esa.updateRecord(new Esa.UpdateRecordRequest({
      recordId: Number(record.recordId),
      ...request,
    })), 'esa'));
    this.clearResourceCache(accountId, 'esa');
    return { record_id: String(record.recordId), requestId: body.requestId || '' };
  }

  async deleteEsaRecord(accountId, recordId) {
    const account = this.getAccount(accountId);
    const { esa, record } = await this.getEsaRecord(account, recordId);
    const body = getBody(await this.request(() => esa.deleteRecord(new Esa.DeleteRecordRequest({ recordId: Number(record.recordId) })), 'esa'));
    this.clearResourceCache(accountId, 'esa');
    return { record_id: String(record.recordId), requestId: body.requestId || '' };
  }

  async setEsaRecordProxy(accountId, recordId, proxied) {
    const account = this.getAccount(accountId);
    const { esa, record } = await this.getEsaRecord(account, recordId);
    if (!['A/AAAA', 'CNAME'].includes(String(record.recordType || '').toUpperCase())) {
      throw new AliyunServiceError('只有 A/AAAA 和 CNAME 记录支持代理加速', 'ProxyUnsupported');
    }
    const request = this.normalizeEsaRecordOptions({
      type: record.recordType,
      value: record.data && record.data.value,
      ttl: record.ttl,
      proxied: proxied === true,
    }, record);
    const body = getBody(await this.request(() => esa.updateRecord(new Esa.UpdateRecordRequest({ recordId: Number(record.recordId), ...request })), 'esa'));
    this.clearResourceCache(accountId, 'esa');
    return { record_id: String(record.recordId), proxied: proxied === true, requestId: body.requestId || '' };
  }

  async listEsaOrigins(accountId, siteId) {
    const account = this.getAccount(accountId);
    const { esa } = this.createClients(account);
    const normalizedSiteId = this.normalizeEsaSiteId(siteId);
    const results = await Promise.allSettled([
      this.request(() => esa.listOriginPools(new Esa.ListOriginPoolsRequest({
        siteId: normalizedSiteId,
        pageNumber: 1,
        pageSize: 500,
      })), 'esa'),
      this.request(() => esa.listOriginRules(new Esa.ListOriginRulesRequest({
        siteId: normalizedSiteId,
        pageNumber: 1,
        pageSize: 500,
      })), 'esa'),
    ]);
    const poolBody = results[0].status === 'fulfilled' ? getBody(results[0].value) : {};
    const ruleBody = results[1].status === 'fulfilled' ? getBody(results[1].value) : {};
    const errors = [];
    if (results[0].status === 'rejected') {
      const error = normalizeError(results[0].reason, 'esa');
      errors.push({ module: 'origin_pools', message: error.message, errorCode: error.code, requestId: error.requestId });
    }
    if (results[1].status === 'rejected') {
      const error = normalizeError(results[1].reason, 'esa');
      errors.push({ module: 'origin_rules', message: error.message, errorCode: error.code, requestId: error.requestId });
    }
    return {
      pools: (poolBody.originPools || []).map(pool => ({
        pool_id: String(pool.id || ''),
        name: pool.name || '',
        enabled: !!pool.enabled,
        record_name: pool.recordName || '',
        origins: (pool.origins || []).map(origin => ({
          origin_id: String(origin.id || ''),
          name: origin.name || '',
          address: origin.address || '',
          type: origin.type || '',
          enabled: !!origin.enabled,
          weight: Number(origin.weight || 0),
          host_header: (() => {
            const header = origin.header && (origin.header.Host || origin.header.host);
            return Array.isArray(header) ? header.join(', ') : header || '';
          })(),
        })),
      })),
      rules: (ruleBody.configs || []).map(rule => ({
        config_id: String(rule.configId || ''),
        config_type: rule.configType || '',
        rule_name: rule.ruleName || '',
        rule_enable: rule.ruleEnable || '',
        rule: rule.rule || '',
        origin_scheme: rule.originScheme || '',
        origin_host: rule.originHost || '',
        origin_http_port: rule.originHttpPort || '',
        origin_https_port: rule.originHttpsPort || '',
        origin_sni: rule.originSni || '',
        origin_verify: rule.originVerify || '',
      })),
      errors,
      partial: errors.length > 0,
      requestId: poolBody.requestId || ruleBody.requestId || '',
    };
  }

  esaCertificateView(item) {
    const utc = value => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value || '') ? `${value.replace(' ', 'T')}Z` : value || '';
    return { certificate_id: String(item.id || ''), name: item.name || '', common_name: item.commonName || '', sans: item.SAN || '', type: item.type || '', status: item.status || '', issuer: item.issuerCN || item.issuer || '',
      not_before: utc(item.notBefore), not_after: utc(item.notAfter), public_key_algorithm: item.pubAlg || '', signature_algorithm: item.sigAlg || '', update_time: utc(item.updateTime || item.createTime) };
  }

  async listEsaCertificatePool(esa, siteId) {
    const certificates = [];
    for (let page = 1; page <= 1000; page += 1) {
      const body = getBody(await this.request(() => esa.listCertificates(new Esa.ListCertificatesRequest({ siteId, pageNumber: page, pageSize: 50, validOnly: false })), 'esa'));
      const rows = body.result || [];
      certificates.push(...rows.map(item => this.esaCertificateView(item)));
      if (!rows.length || certificates.length >= Number(body.totalCount) || rows.length < 50) return certificates;
    }
    throw new AliyunServiceError('证书数量过多，无法完整读取，请在阿里云控制台核对', 'CertificateListTooLarge');
  }

  async listEsaCertificates(accountId, options = {}) {
    const account = this.getAccount(accountId);
    const { esa } = this.createClients(account);
    const siteId = this.normalizeEsaSiteId(options.site_id);
    const keyword = String(options.keyword || '').trim();
    let recordBody;
    const siteRecords = [];
    for (let page = 1; ; page += 1) {
      recordBody = getBody(await this.request(() => esa.listRecords(new Esa.ListRecordsRequest({
        siteId, pageNumber: page, pageSize: 500,
        ...(keyword ? { recordName: keyword, recordMatchType: 'fuzzy' } : {}),
      })), 'esa'));
      const rows = recordBody.records || [];
      siteRecords.push(...rows);
      if (!rows.length || siteRecords.length >= Number(recordBody.totalCount) || rows.length < 500) break;
    }
    const recordNames = Array.from(new Set(siteRecords
      .map(item => String(item.recordName || '').trim())
      .filter(Boolean)));
    const recordNameBatches = [];
    for (let index = 0; index < recordNames.length; index += 20) {
      recordNameBatches.push(recordNames.slice(index, index + 20));
    }
    const certificateResults = await Promise.allSettled(recordNameBatches.map(batch => this.request(() =>
      esa.listCertificatesByRecord(new Esa.ListCertificatesByRecordRequest({
        siteId,
        recordName: batch.join(','),
        detail: true,
        validOnly: false,
      })), 'esa'
    )));
    const httpsResults = await Promise.allSettled([
      this.request(() => esa.listHttpsBasicConfigurations(new Esa.ListHttpsBasicConfigurationsRequest({
        siteId,
        pageNumber: 1,
        pageSize: 500,
      })), 'esa'),
      this.request(() => esa.listHttpsApplicationConfigurations(new Esa.ListHttpsApplicationConfigurationsRequest({
        siteId,
        pageNumber: 1,
        pageSize: 500,
      })), 'esa'),
      this.listEsaCertificatePool(esa, siteId),
    ]);
    const certificateMatches = new Map();
    certificateResults.forEach((batchResult, index) => {
      if (batchResult.status !== 'fulfilled') return;
      const body = getBody(batchResult.value);
      (body.result || []).forEach(item => {
        certificateMatches.set(String(item.recordName || '').trim().toLowerCase(), item);
      });
      // 单条批次响应可能省略 RecordName，保留兼容处理。
      if (recordNameBatches[index].length === 1 && (body.result || []).length === 1) {
        certificateMatches.set(recordNameBatches[index][0].toLowerCase(), body.result[0]);
      }
    });
    const records = recordNames.map(recordName => {
      const result = certificateMatches.get(recordName.toLowerCase()) || {};
      return {
        record_name: result.recordName || recordName,
        status: result.status || 'none',
        applying_count: Number(result.applylingCount || 0),
        certificates: (result.certificates || []).map(item => this.esaCertificateView(item)),
        error: '',
      };
    });
    const basicBody = httpsResults[0].status === 'fulfilled' ? getBody(httpsResults[0].value) : {};
    const applicationBody = httpsResults[1].status === 'fulfilled' ? getBody(httpsResults[1].value) : {};
    const errors = certificateResults
      .map((result, index) => result.status === 'rejected' ? { module: recordNameBatches[index].join(', '), ...normalizeError(result.reason, 'esa') } : null)
      .filter(Boolean);
    if (httpsResults[0].status === 'rejected') errors.push({ module: 'https_basic', ...normalizeError(httpsResults[0].reason, 'esa') });
    if (httpsResults[1].status === 'rejected') errors.push({ module: 'https_application', ...normalizeError(httpsResults[1].reason, 'esa') });
    if (httpsResults[2].status === 'rejected') errors.push({ module: 'certificate_pool', ...normalizeError(httpsResults[2].reason, 'esa') });
    return {
      records,
      certificates: httpsResults[2].status === 'fulfilled' ? httpsResults[2].value : [],
      https_basic: (basicBody.configs || []).map(item => ({
        config_id: String(item.configId || ''),
        config_type: item.configType || '',
        rule_name: item.ruleName || '',
        https: item.https || '',
        http2: item.http2 || '',
        http3: item.http3 || '',
        tls10: item.tls10 || '',
        tls11: item.tls11 || '',
        tls12: item.tls12 || '',
        tls13: item.tls13 || '',
        ocsp_stapling: item.ocspStapling || '',
        ciphersuite_group: item.ciphersuiteGroup || '',
      })),
      https_application: (applicationBody.configs || []).map(item => ({
        config_id: String(item.configId || ''),
        config_type: item.configType || '',
        rule_name: item.ruleName || '',
        https_force: item.httpsForce || '',
        https_force_code: item.httpsForceCode || '',
        hsts: item.hsts || '',
        hsts_max_age: item.hstsMaxAge || '',
        hsts_include_subdomains: item.hstsIncludeSubdomains || '',
      })),
      total: records.length,
      partial: errors.length > 0,
      errors,
      requestId: recordBody.requestId || basicBody.requestId || applicationBody.requestId || '',
    };
  }

  async uploadEsaCertificate(accountId, data = {}) {
    const account = this.getAccount(accountId);
    const { esa } = this.createClients(account);
    const siteId = this.normalizeEsaSiteId(data.site_id);
    const site = getBody(await this.request(() => esa.getSite(new Esa.GetSiteRequest({ siteId })), 'esa')).siteModel || {};
    const { name, certificate, privateKey } = this.normalizeEdgeCertificate(data, 'esa', site.siteName);
    const body = getBody(await this.requestCertificateUpload(() => esa.setCertificate(new Esa.SetCertificateRequest({
      siteId,
      name,
      type: 'upload',
      certificate,
      privateKey,
    })), 'esa'));
    this.clearResourceCache(accountId, 'esa');
    return { certificate_id: String(body.id || ''), name, requestId: body.requestId || '' };
  }

  normalizeEdgeCertificate(data, product, target) {
    const hostname = String(target || '').trim().toLowerCase();
    if (!hostname) throw new AliyunServiceError('未取得目标域名，请刷新后重试', 'MissingCertificateDomain');
    const certificate = String(data.certificate || '').trim();
    const privateKey = String(data.private_key || '').trim();
    if (certificate.length > 128 * 1024 || privateKey.length > 32 * 1024) throw new AliyunServiceError('证书或私钥内容过长', 'InvalidCertificateContent');
    const blocks = certificate.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [];
    if (!blocks.length || certificate.replace(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g, '').trim()) {
      throw new AliyunServiceError('请填写 PEM 格式的证书链，服务器证书放在第一段', 'InvalidCertificateContent');
    }
    let leaf;
    let key;
    try {
      leaf = new X509Certificate(blocks[0]);
      blocks.slice(1).forEach(block => new X509Certificate(block));
    } catch { throw new AliyunServiceError('无法解析 PEM 证书，请检查完整的证书链', 'InvalidCertificateContent'); }
    try { key = createPrivateKey(privateKey); }
    catch { throw new AliyunServiceError('无法解析私钥，请填写无密码保护的 PEM 私钥', 'InvalidCertificatePrivateKey'); }
    if (!leaf.checkPrivateKey(key)) throw new AliyunServiceError('证书与私钥不匹配', 'CertificateKeyMismatch');
    if (leaf.ca) throw new AliyunServiceError('第一段必须是服务器证书，不能是 CA 证书', 'InvalidCertificateContent');
    if (Date.parse(leaf.validFrom) > Date.now() || Date.parse(leaf.validTo) <= Date.now()) throw new AliyunServiceError('证书尚未生效或已经过期', 'InvalidCertificateValidity');
    const dnsNames = (leaf.subjectAltName || '').split(/,\s*/).filter(item => item.startsWith('DNS:')).map(item => item.slice(4).toLowerCase());
    const matches = product === 'esa'
      ? !!leaf.checkHost(hostname) || dnsNames.some(name => name.endsWith(`.${hostname}`))
      : hostname.startsWith('*.') ? dnsNames.includes(hostname) : !!leaf.checkHost(hostname);
    if (!matches) throw new AliyunServiceError('证书覆盖的域名与目标站点或加速域名不匹配', 'CertificateDomainMismatch');
    const stamp = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date()).replace(/\D/g, '');
    const name = String(data.name || '').trim() || `${product}-${hostname.replace('*', 'wildcard').slice(0, 85)}-${stamp}-${randomBytes(3).toString('hex')}`;
    if (name.length > 128 || !/^[a-zA-Z0-9._-]+$/.test(name)) throw new AliyunServiceError('证书名称限 128 位英文字母、数字、点、下划线或连字符', 'InvalidCertificateName');
    return { name, certificate, privateKey };
  }

  async requestCertificateUpload(handler, product) {
    try { return await this.request(handler, product); }
    catch (error) {
      const normalized = normalizeError(error, product);
      // 证书接口的异常可能携带提交内容，不向界面、日志或错误详情回传原始报文。
      const messages = {
        ...ESA_RECORD_ERROR_MESSAGES,
        'Certificate.Duplicated': '证书名称已存在，请换一个名称后重试',
        'CertificateContent.Duplicated': '该证书已上传，请勿重复提交',
        'CertNameAlreadyExists': '证书名称已存在，请换一个名称后重试',
        'Certificate.MissMatch': '证书与私钥不匹配',
        'Certificate.Expired': '证书已过期，请更换有效证书',
      };
      const code = /^[\w.-]{1,100}$/.test(normalized.code) ? normalized.code : 'CertificateUploadFailed';
      throw new AliyunServiceError(messages[code] || getStatusErrorMessage(product, normalized.status) || `证书上传失败（${code}），请检查证书及云端配置`, code, normalized.requestId);
    }
  }

  normalizeEsaPurgeType(type) {
    if (!['file', 'directory'].includes(type)) throw new AliyunServiceError('请选择地址或目录刷新', 'InvalidPurgeType');
    return type;
  }

  async getEsaPurgeQuota(accountId, data = {}) {
    const { esa } = this.createClients(this.getAccount(accountId));
    const type = this.normalizeEsaPurgeType(data.type);
    const body = getBody(await this.request(() => esa.getPurgeQuota(new Esa.GetPurgeQuotaRequest({ siteId: this.normalizeEsaSiteId(data.site_id), type })), 'esa'));
    const number = value => /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
    const quota = number(body.quota), used = number(body.usage), quota30 = number(body.quota30Day), used30 = number(body.usage30Day);
    return { quota, used, remaining: quota !== null && used !== null ? Math.max(0, quota - used) : null,
      quota_30_day: quota30, used_30_day: used30, remaining_30_day: quota30 > 0 && used30 !== null ? Math.max(0, quota30 - used30) : null, requestId: body.requestId || '' };
  }

  async purgeEsaCaches(accountId, data = {}) {
    const { esa } = this.createClients(this.getAccount(accountId));
    const siteId = this.normalizeEsaSiteId(data.site_id);
    const type = this.normalizeEsaPurgeType(data.type);
    const text = String(data.content || '').trim();
    if (text.length > 2 * 1024 * 1024) throw new AliyunServiceError('刷新内容过长，请减少地址数量', 'TooManyPurgeEntries');
    const entries = [...new Set(text.split(/\r?\n/).map(item => item.trim()).filter(Boolean))];
    const limit = type === 'file' ? 1000 : 100;
    if (!entries.length || entries.length > limit) throw new AliyunServiceError(`请填写 1–${limit} 条${type === 'file' ? '地址' : '目录'}，每行一条`, 'InvalidPurgeEntries');
    const site = getBody(await this.request(() => esa.getSite(new Esa.GetSiteRequest({ siteId })), 'esa')).siteModel || {};
    const siteName = String(site.siteName || '').toLowerCase();
    if (!siteName) throw new AliyunServiceError('未取得站点域名，请刷新后重试', 'MissingSiteName');
    const hosts = new Set();
    entries.forEach((entry, index) => {
      let url;
      try { url = new URL(entry); } catch { throw new AliyunServiceError(`第 ${index + 1} 行不是有效 URL`, 'InvalidPurgeUrl'); }
      if (!/^https?:\/\//i.test(entry) || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || /[\s*\\]/.test(entry)) throw new AliyunServiceError(`第 ${index + 1} 行请填写不含通配符、凭据或片段的完整 HTTP/HTTPS 地址`, 'InvalidPurgeUrl');
      const host = url.hostname.toLowerCase();
      if (host !== siteName && !host.endsWith(`.${siteName}`)) throw new AliyunServiceError(`第 ${index + 1} 行不属于当前 ESA 站点`, 'PurgeDomainMismatch');
      if (type === 'directory' && (!entry.endsWith('/') || url.search)) throw new AliyunServiceError(`第 ${index + 1} 行目录须以 / 结尾且不能包含查询参数`, 'InvalidPurgeDirectory');
      hosts.add(host);
    });
    if (hosts.size > 10) throw new AliyunServiceError('单次刷新最多包含 10 个不同域名', 'TooManyPurgeDomains');
    const quota = await this.getEsaPurgeQuota(accountId, data);
    if (quota.remaining !== null && entries.length > quota.remaining || quota.remaining_30_day !== null && entries.length > quota.remaining_30_day) throw new AliyunServiceError('剩余刷新额度不足，请减少数量或调整套餐', 'PurgeQuotaExceeded');
    const body = getBody(await this.request(() => esa.purgeCaches(new Esa.PurgeCachesRequest({ siteId, type,
      content: new Esa.PurgeCachesRequestContent(type === 'file' ? { files: entries } : { directories: entries }), force: false,
    })), 'esa'));
    return { task_id: String(body.taskId || ''), count: entries.length, requestId: body.requestId || '' };
  }

  async listEsaPurgeTasks(accountId, data = {}) {
    const { esa } = this.createClients(this.getAccount(accountId));
    const type = this.normalizeEsaPurgeType(data.type);
    const body = getBody(await this.request(() => esa.describePurgeTasks(new Esa.DescribePurgeTasksRequest({
      siteId: this.normalizeEsaSiteId(data.site_id), type, pageNumber: Math.min(100000, Math.max(1, Number(data.page) || 1)), pageSize: 20,
      startTime: new Date(Date.now() - 48 * 3600000).toISOString(), endTime: new Date().toISOString(),
    })), 'esa'));
    return { data: (body.tasks || []).map((item, index) => ({ row_key: `${item.taskId}:${index}`, task_id: String(item.taskId || ''), content: item.content || '', status: item.status || '', progress: item.process || '', description: item.description || '', create_time: item.createTime || '' })), total: Number(body.totalCount || 0), requestId: body.requestId || '' };
  }

  async getEsaHttpsConfiguration(accountId, data = {}) {
    const { esa } = this.createClients(this.getAccount(accountId));
    const siteId = this.normalizeEsaSiteId(data.site_id);
    const site = getBody(await this.request(() => esa.getSite(new Esa.GetSiteRequest({ siteId })), 'esa')).siteModel || {};
    // 版本管理需要选择环境、创建和发布版本，不能把默认版本 0 当成当前线上版本修改。
    if (site.versionManagement) return { read_only: true, notice: '该站点已启用配置版本管理，请在阿里云控制台选择目标环境修改 HTTPS 设置。', enabled: null, https_enabled: null, code: '301', can_enable: false, rule_count: 0 };
    const [basic, application, rules, certs] = await Promise.all([
      this.request(() => esa.listHttpsBasicConfigurations(new Esa.ListHttpsBasicConfigurationsRequest({ siteId, configType: 'global', pageNumber: 1, pageSize: 1 })), 'esa'),
      this.request(() => esa.listHttpsApplicationConfigurations(new Esa.ListHttpsApplicationConfigurationsRequest({ siteId, configType: 'global', pageNumber: 1, pageSize: 1 })), 'esa'),
      this.request(() => esa.listHttpsApplicationConfigurations(new Esa.ListHttpsApplicationConfigurationsRequest({ siteId, configType: 'rule', pageNumber: 1, pageSize: 1 })), 'esa'),
      this.request(() => esa.listCertificates(new Esa.ListCertificatesRequest({ siteId, validOnly: true, pageNumber: 1, pageSize: 50 })), 'esa'),
    ]);
    const global = (getBody(application).configs || [])[0];
    const basicGlobal = (getBody(basic).configs || [])[0];
    const httpsEnabled = basicGlobal ? basicGlobal.https === 'on' : null;
    const valid = (getBody(certs).result || []).map(item => this.esaCertificateView(item)).some(item => Date.parse(item.not_before) <= Date.now() && Date.parse(item.not_after) > Date.now());
    return { enabled: global?.httpsForce === 'on', code: global?.httpsForceCode || '301', config_id: global?.configId ? String(global.configId) : '', https_enabled: httpsEnabled, can_enable: httpsEnabled === true && valid, rule_count: Number(getBody(rules).totalCount || 0), read_only: false };
  }

  async listEsaProtocolConfigs(esa, method, Request, siteId) {
    const configs = [];
    for (let page = 1; page <= 1000; page += 1) {
      const body = getBody(await this.request(() => esa[method](new Request({ siteId, pageNumber: page, pageSize: 500 })), 'esa'));
      const rows = body.configs || [];
      configs.push(...rows);
      if (!rows.length || rows.length < 500 || configs.length >= Number(body.totalCount)) return configs;
    }
    throw new AliyunServiceError('规则数量过多，无法完整读取，请在阿里云控制台核对', 'ProtocolRulesTooLarge');
  }

  async getEsaProtocolContext(esa, siteId) {
    const site = getBody(await this.request(() => esa.getSite(new Esa.GetSiteRequest({ siteId })), 'esa')).siteModel || {};
    if (!site.siteName) throw new AliyunServiceError('未取得站点域名，请刷新后重试', 'MissingSiteName');
    const context = { site_name: String(site.siteName).toLowerCase(), version_managed: !!site.versionManagement, application: [], redirects: [], basic: [] };
    if (context.version_managed) return context;
    [context.application, context.redirects, context.basic] = await Promise.all([
      this.listEsaProtocolConfigs(esa, 'listHttpsApplicationConfigurations', Esa.ListHttpsApplicationConfigurationsRequest, siteId),
      this.listEsaProtocolConfigs(esa, 'listRedirectRules', Esa.ListRedirectRulesRequest, siteId),
      this.listEsaProtocolConfigs(esa, 'listHttpsBasicConfigurations', Esa.ListHttpsBasicConfigurationsRequest, siteId),
    ]);
    return context;
  }

  normalizeEsaProtocolHost(value, siteName) {
    const host = String(value || '').trim().toLowerCase();
    if (host.length > 253 || !/^(?:\*\.)?[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) || host !== siteName && !host.endsWith(`.${siteName}`)) {
      throw new AliyunServiceError('协议配置的域名不属于当前站点或格式不正确', 'InvalidProtocolHost');
    }
    return host;
  }

  async getEsaRecordProtocols(accountId, data = {}) {
    const names = Array.isArray(data.record_names) ? [...new Set(data.record_names)] : [];
    if (!names.length || names.length > 100) throw new AliyunServiceError('单次查询需要 1–100 个域名', 'InvalidProtocolHosts');
    const { esa } = this.createClients(this.getAccount(accountId));
    const context = await this.getEsaProtocolContext(esa, this.normalizeEsaSiteId(data.site_id));
    return { protocols: Object.fromEntries(names.map(name => {
      const host = this.normalizeEsaProtocolHost(name, context.site_name);
      return [host, protocolState(host, context)];
    })) };
  }

  async writeEsaProtocolRule(esa, siteId, kind, current, desired) {
    const https = kind === 'https';
    if (!desired) {
      if (!current) return;
      const method = https ? 'deleteHttpsApplicationConfiguration' : 'deleteRedirectRule';
      const Request = https ? Esa.DeleteHttpsApplicationConfigurationRequest : Esa.DeleteRedirectRuleRequest;
      return this.request(() => esa[method](new Request({ siteId, configId: Number(current.configId) })), 'esa');
    }
    const method = https ? (current ? 'updateHttpsApplicationConfiguration' : 'createHttpsApplicationConfiguration') : (current ? 'updateRedirectRule' : 'createRedirectRule');
    const Request = https ? (current ? Esa.UpdateHttpsApplicationConfigurationRequest : Esa.CreateHttpsApplicationConfigurationRequest) : (current ? Esa.UpdateRedirectRuleRequest : Esa.CreateRedirectRuleRequest);
    const fields = https ? ['ruleName', 'ruleEnable', 'rule', 'sequence', 'httpsForce', 'httpsForceCode'] : ['ruleName', 'ruleEnable', 'rule', 'sequence', 'type', 'targetUrl', 'statusCode', 'reserveQueryString'];
    const request = { siteId, ...(current ? { configId: Number(current.configId) } : {}) };
    fields.forEach(field => { if (desired[field] !== undefined) request[field] = desired[field]; });
    return this.request(() => esa[method](new Request(request)), 'esa');
  }

  async setEsaRecordProtocol(accountId, data = {}) {
    const key = `${accountId}:${this.normalizeEsaSiteId(data.site_id)}`;
    if (esaProtocolChanges.has(key)) throw new AliyunServiceError('该站点正在修改访问协议，请稍后重试', 'ProtocolChangeInProgress');
    esaProtocolChanges.add(key);
    try { return await this.applyEsaRecordProtocol(accountId, data); }
    finally { esaProtocolChanges.delete(key); }
  }

  async applyEsaRecordProtocol(accountId, data) {
    if (!['original', 'https', 'http'].includes(data.mode)) throw new AliyunServiceError('请选择原样或协议跳转方向', 'InvalidProtocolMode');
    const { esa, record } = await this.getEsaRecord(this.getAccount(accountId), data.record_id);
    const siteId = this.normalizeEsaSiteId(data.site_id);
    if (Number(record.siteId) !== siteId || !record.proxied || !['A/AAAA', 'A', 'AAAA', 'CNAME'].includes(record.recordType)) throw new AliyunServiceError('仅支持当前站点已开启 ESA 代理的地址或 CNAME 记录', 'ProtocolRecordNotProxied');
    const context = await this.getEsaProtocolContext(esa, siteId);
    const host = this.normalizeEsaProtocolHost(record.recordName, context.site_name);
    const state = protocolState(host, context);
    if (state.read_only) throw new AliyunServiceError(state.notice, 'ProtocolRulesReadOnly');
    if (data.mode === 'http' && state.hsts) throw new AliyunServiceError('该域名存在 HSTS，切换到 HTTP 会导致循环跳转；请先在控制台处理 HSTS，并考虑浏览器缓存的有效期', 'ProtocolHstsConflict');
    if (data.mode !== 'original') {
      if (!state.https_enabled) throw new AliyunServiceError('请先启用该域名的 HTTPS 并配置有效证书', 'HttpsCertificateRequired');
      const body = getBody(await this.request(() => esa.listCertificatesByRecord(new Esa.ListCertificatesByRecordRequest({ siteId, recordName: host, detail: true, validOnly: true })), 'esa'));
      const valid = (body.result || []).some(item => (item.certificates || []).map(cert => this.esaCertificateView(cert)).some(cert => Date.parse(cert.not_before) <= Date.now() && Date.parse(cert.not_after) > Date.now()));
      if (!valid) throw new AliyunServiceError('该域名没有有效且匹配的边缘证书，请先上传或申请证书', 'HttpsCertificateRequired');
    }
    const names = protocolRules(host);
    const owned = ownedRules(host, context);
    const previous = { https: owned.https ? { ...owned.https } : null, redirect: owned.redirect ? { ...owned.redirect } : null };
    const https = { ruleName: names.httpsName, rule: names.hostRule, ruleEnable: 'on', sequence: previous.https?.sequence || 1, httpsForce: data.mode === 'https' ? 'on' : 'off', httpsForceCode: '307' };
    const reverse = data.mode === 'http' ? { ruleName: names.redirectName, rule: names.redirectRule, ruleEnable: 'on', sequence: previous.redirect?.sequence || 1, type: 'dynamic', targetUrl: names.targetUrl, statusCode: '307', reserveQueryString: 'on' } : null;
    // 先解除旧方向，再启用新方向，避免同时生效形成跳转环路；失败时恢复本应用管理的规则。
    try {
      if (data.mode === 'http') {
        await this.writeEsaProtocolRule(esa, siteId, 'https', previous.https, https);
        await this.writeEsaProtocolRule(esa, siteId, 'redirect', previous.redirect, reverse);
      } else {
        await this.writeEsaProtocolRule(esa, siteId, 'redirect', previous.redirect, null);
        await this.writeEsaProtocolRule(esa, siteId, 'https', previous.https, https);
      }
    } catch (error) {
      try {
        const now = ownedRules(host, await this.getEsaProtocolContext(esa, siteId));
        if (now.altered) throw new Error('规则已被其他操作修改');
        if (previous.redirect && previous.redirect.ruleEnable !== 'off') {
          await this.writeEsaProtocolRule(esa, siteId, 'https', now.https, previous.https);
          await this.writeEsaProtocolRule(esa, siteId, 'redirect', now.redirect, previous.redirect);
        } else {
          await this.writeEsaProtocolRule(esa, siteId, 'redirect', now.redirect, previous.redirect);
          await this.writeEsaProtocolRule(esa, siteId, 'https', now.https, previous.https);
        }
      } catch { throw new AliyunServiceError('协议修改失败，未能恢复全部原规则，请到阿里云控制台核对该域名的 HTTPS 和重定向规则', 'ProtocolRestoreFailed'); }
      const normalized = normalizeError(error, 'esa');
      throw new AliyunServiceError(`协议修改失败，已恢复原规则：${normalized.message}`, 'ProtocolUpdateFailed', normalized.requestId);
    }
    return { host, mode: data.mode };
  }

  async getEsaUrlRankings(accountId, siteId, host, range, onProgress) {
    const startedAt = Date.now();
    const reportProgress = progress => {
      if (typeof onProgress !== 'function') return;
      try {
        onProgress({ ...progress, elapsed_ms: Date.now() - startedAt });
      } catch (_error) {
        // 前端窗口关闭时忽略进度通知失败，不影响日志处理。
      }
    };
    const account = this.getAccount(accountId);
    const { esa } = this.createClients(account);
    const selectedHost = String(host || '').trim().toLowerCase();
    if (!selectedHost) return { urls: [], url_traffic: [], host: '', log_count: 0, total_log_count: 0, truncated: false, update_time: 0 };

    const logInfos = [];
    let pageNumber = 1;
    let totalLogCount = 0;
    let requestId = '';
    reportProgress({ stage: 'listing', current: 0, total: 0, percentage: 3, message: '正在获取 ESA 日志清单' });
    while (logInfos.length < ESA_LOG_MAX_FILES) {
      const body = getBody(await this.request(() => esa.describeSiteLogs(new Esa.DescribeSiteLogsRequest({
        siteId: Number(siteId),
        startTime: range.startTime,
        endTime: range.endTime,
        pageNumber,
        pageSize: Math.min(1000, ESA_LOG_MAX_FILES),
      })), 'esa', { retries: READ_RETRY_COUNT }));
      requestId = requestId || body.requestId || '';
      const detail = (body.siteLogDetails || [])[0] || {};
      const infos = Array.isArray(detail.logInfos) ? detail.logInfos : [];
      const pageInfo = detail.pageInfos || {};
      totalLogCount = Math.max(totalLogCount, Number(pageInfo.totalCount || detail.logCount || 0));
      logInfos.push(...infos.filter(item => item && item.logPath));
      reportProgress({
        stage: 'listing',
        current: logInfos.length,
        total: totalLogCount || logInfos.length,
        percentage: Math.min(10, totalLogCount ? 3 + Math.round(logInfos.length / totalLogCount * 7) : 8),
        message: '正在获取 ESA 日志清单',
      });
      if (!infos.length || logInfos.length >= totalLogCount || infos.length < ESA_LOG_MAX_FILES) break;
      pageNumber += 1;
    }

    const candidates = logInfos.slice(0, ESA_LOG_MAX_FILES).filter(item => {
      const size = Number(item.logSize || 0);
      return !size || size <= ESA_LOG_MAX_FILE_BYTES;
    });
    let selectedBytes = 0;
    const selectedInfos = [];
    let truncated = candidates.length < logInfos.length || logInfos.length > ESA_LOG_MAX_FILES || totalLogCount > logInfos.length;
    for (const info of candidates) {
      const size = Number(info.logSize || 0);
      if (size && selectedBytes + size > ESA_LOG_MAX_COMPRESSED_BYTES) {
        truncated = true;
        continue;
      }
      selectedBytes += size;
      selectedInfos.push(info);
    }
    reportProgress({
      stage: 'preparing',
      current: 0,
      total: selectedInfos.length,
      percentage: 10,
      message: selectedInfos.length ? `已准备 ${selectedInfos.length} 份日志，准备开始处理` : '当前时间范围没有可用日志',
    });
    const errors = [];
    const byUrl = new Map();
    let rowCount = 0;
    let completedFiles = 0;
    await Promise.all(selectedInfos.map(info => runEsaLogDownload(async () => {
      try {
        const buffer = await downloadHttpsBuffer(info.logPath);
        forEachEsaLogRow(buffer, row => {
          rowCount += 1;
          const rowHost = String(row.ClientRequestHost || '').trim().toLowerCase();
          if (!rowHost || rowHost !== selectedHost) return;
          const requestUri = String(row.ClientRequestURI || '/').trim() || '/';
          let url;
          try {
            const scheme = String(row.ClientRequestScheme || 'https').trim().toLowerCase() === 'http' ? 'http' : 'https';
            url = new URL(requestUri, `${scheme}://${rowHost}`).toString();
          } catch (_error) {
            return;
          }
          const item = byUrl.get(url) || { name: url, requests: 0, traffic: 0 };
          item.requests += 1;
          item.traffic += Math.max(0, finiteNumber(row.EdgeResponseBytes, finiteNumber(row.EdgeResponseBodyBytes)));
          byUrl.set(url, item);
        });
      } catch (error) {
        const normalized = normalizeError(error, 'esa');
        errors.push({ message: normalized.message, errorCode: normalized.code, requestId: normalized.requestId || '' });
        Log.warn(`[aliyun][esa-traffic-log] ${JSON.stringify({ accountId: Number(accountId), siteId: Number(siteId), host: selectedHost, logName: String(info.logName || '').slice(0, 180), errorCode: normalized.code, message: normalized.message })}`);
      } finally {
        completedFiles += 1;
        const total = selectedInfos.length || 1;
        reportProgress({
          stage: 'processing',
          current: completedFiles,
          total: selectedInfos.length,
          percentage: Math.min(95, 10 + Math.round(completedFiles / total * 85)),
          message: `正在处理日志 ${completedFiles}/${selectedInfos.length}`,
        });
      }
    })));
    reportProgress({ stage: 'ranking', current: selectedInfos.length, total: selectedInfos.length, percentage: 98, message: '正在生成 URL 排行' });
    const values = Array.from(byUrl.values());
    if (selectedInfos.length && errors.length === selectedInfos.length) {
      throw new AliyunServiceError('所有 ESA 离线日志均下载失败，请稍后重试', errors[0].errorCode || 'EsaLogDownloadFailed', errors[0].requestId || '', errors[0].message || '');
    }
    const result = {
      urls: values.slice().sort((a, b) => b.requests - a.requests || a.name.localeCompare(b.name)).slice(0, 10),
      url_traffic: values.slice().sort((a, b) => b.traffic - a.traffic || a.name.localeCompare(b.name)).slice(0, 10),
      host: selectedHost,
      log_count: selectedInfos.length,
      total_log_count: totalLogCount || logInfos.length,
      row_count: rowCount,
      truncated,
      errors,
      requestId,
      update_time: Math.floor(Date.now() / 1000),
    };
    reportProgress({ stage: 'complete', current: selectedInfos.length, total: selectedInfos.length, percentage: 100, message: '已完成 URL 排行' });
    return result;
  }

  async getEsaUrlRankingAnalytics(accountId, options = {}, onProgress) {
    const siteId = this.normalizeEsaSiteId(options.site_id);
    const host = String(options.domain_name || '').trim().toLowerCase();
    if (!host || !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host)) {
      throw new AliyunServiceError('请选择要查看 URL 排行的域名', 'EsaUrlRankingDomainRequired');
    }
    const range = normalizeAnalyticsRange(options);
    const cacheKey = `esa-url-rankings:${accountId}:${siteId}:${host}:${analyticsCacheRangeKey(range, options)}`;
    const now = Math.floor(Date.now() / 1000);
    const cacheTtl = this.esaUrlRankingTtl(range);
    if (options.force === true) listCache.delete(cacheKey);
    const cached = listCache.get(cacheKey);
    if (cached && now - cached.time < cacheTtl) return { ...cached.data, cached: true };
    if (options.force !== true) {
      this.cleanupEsaUrlRankingCache(now);
      const diskCached = this.readEsaUrlRankingCache(cacheKey, cacheTtl, now);
      if (diskCached) {
        listCache.set(cacheKey, { time: Number(diskCached.update_time) || now, data: diskCached });
        return diskCached;
      }
    }
    const existingRequest = esaUrlRankingRequests.get(cacheKey);
    if (existingRequest) return existingRequest;
    const request = this.getEsaUrlRankings(accountId, siteId, host, range, onProgress)
      .then(data => {
        const result = { ...data, range: { key: range.range, start_time: range.startTime, end_time: range.endTime }, cached: false };
        listCache.set(cacheKey, { time: Math.floor(Date.now() / 1000), data: result });
        this.writeEsaUrlRankingCache(cacheKey, accountId, result);
        return result;
      })
      .catch(error => {
        const normalized = normalizeError(error, 'esa');
        Log.warn(`[aliyun][esa-traffic] ${JSON.stringify({ accountId: Number(accountId), siteId, host, endpoint: 'DescribeSiteLogs', errorCode: normalized.code, requestId: normalized.requestId || '', message: normalized.message })}`);
        throw normalized;
      });
    const trackedRequest = request.finally(() => {
      if (esaUrlRankingRequests.get(cacheKey) === trackedRequest) esaUrlRankingRequests.delete(cacheKey);
    });
    esaUrlRankingRequests.set(cacheKey, trackedRequest);
    return trackedRequest;
  }

  async getEsaAnalyticsCapabilities(accountId, siteId, force = false) {
    const normalizedSiteId = this.normalizeEsaSiteId(siteId);
    const cacheKey = `esa-capabilities:${accountId}:${normalizedSiteId}`;
    const now = Math.floor(Date.now() / 1000);
    const cached = listCache.get(cacheKey);
    if (!force && cached && now - cached.time < TRAFFIC_ANALYTICS_TTL) return cached.data;
    if (esaCapabilityRequests.has(cacheKey)) return esaCapabilityRequests.get(cacheKey);
    const request = (async () => {
      try {
        const { esa } = this.createClients(this.getAccount(accountId));
        const body = getBody(await this.request(() => esa.listInstanceQuotas(new Esa.ListInstanceQuotasRequest({
          siteId: normalizedSiteId, quotaNames: 'data_timerange',
        })), 'esa'));
        const quota = (body.quotas || []).find(item => item.quotaName === 'data_timerange');
        const minutes = Number(quota && quota.quotaValue);
        if (!Number.isFinite(minutes) || minutes <= 0) {
          throw new AliyunServiceError('未取得有效的监控查询额度，可重试或直接查询监控数据', 'UnknownAnalyticsQuota', body.requestId);
        }
        const data = { status: 'known', max_minutes: minutes, instance_status: body.status || '', requestId: body.requestId || '' };
        listCache.set(cacheKey, { time: Math.floor(Date.now() / 1000), data });
        return data;
      } catch (error) {
        const normalized = normalizeError(error, 'esa');
        const data = { status: 'unknown', max_minutes: null, error: normalized.message, errorCode: normalized.code, requestId: normalized.requestId || '' };
        // 失败也缓存，避免无配额查询权限时每次刷新都重复请求；用户仍可主动重试。
        listCache.set(cacheKey, { time: Math.floor(Date.now() / 1000), data });
        return data;
      }
    })().finally(() => esaCapabilityRequests.delete(cacheKey));
    esaCapabilityRequests.set(cacheKey, request);
    return request;
  }

  async getEsaTrafficAnalytics(accountId, options = {}) {
    const siteId = this.normalizeEsaSiteId(options.site_id);
    const range = normalizeAnalyticsRange(options);
    const capabilities = await this.getEsaAnalyticsCapabilities(accountId, siteId, options.force === true);
    if (capabilities.status === 'known' && range.end - range.start > capabilities.max_minutes * 60000) {
      throw new AliyunServiceError(`当前站点监控最多查询 ${Number((capabilities.max_minutes / 1440).toFixed(2))} 天，请缩短时间范围`, 'AnalyticsRangeNotSupported');
    }
    const cacheKey = `traffic-analytics:esa:${accountId}:${siteId}:${analyticsCacheRangeKey(range, options)}:${range.interval}`;
    const now = Math.floor(Date.now() / 1000);
    if (options.force === true) listCache.delete(cacheKey);
    const cached = listCache.get(cacheKey);
    if (cached && now - cached.time < TRAFFIC_ANALYTICS_TTL) return { ...cached.data, cached: true };
    const existingRequest = esaTrafficRequests.get(cacheKey);
    if (existingRequest) return existingRequest;
    const request = this.fetchEsaTrafficAnalytics(accountId, siteId, range)
      .then(data => {
        listCache.set(cacheKey, { time: Math.floor(Date.now() / 1000), data });
        return data;
      });
    const trackedRequest = request.finally(() => {
      if (esaTrafficRequests.get(cacheKey) === trackedRequest) esaTrafficRequests.delete(cacheKey);
    });
    esaTrafficRequests.set(cacheKey, trackedRequest);
    return trackedRequest;
  }

  async fetchEsaTrafficAnalytics(accountId, siteId, range) {
    const account = this.getAccount(accountId);
    const now = Math.floor(Date.now() / 1000);
    const { esa } = this.createClients(account);
    const common = {
      siteId,
      startTime: range.startTime,
      endTime: range.endTime,
      interval: range.interval,
    };
    const timeSeriesMetrics = [
      { name: 'traffic', module: '总流量与带宽', fieldName: 'Traffic', dimension: 'ALL' },
      { name: 'requests', module: '请求数与 QPS', fieldName: 'Requests', dimension: 'ALL' },
      { name: 'cache', module: '缓存命中率', fieldName: 'Requests', dimension: 'EdgeCacheStatus' },
      { name: 'edge_status', module: '边缘状态码', fieldName: 'Requests', dimension: 'EdgeResponseStatusCode' },
      { name: 'origin_status', module: '源站状态码', fieldName: 'Requests', dimension: 'OriginResponseStatusCode' },
    ];
    const topMetrics = [
      { name: 'domains', module: '域名流量排行', fieldName: 'Traffic', dimension: 'ClientRequestHost' },
      { name: 'regions', module: '地区请求排行', fieldName: 'Requests', dimension: 'ClientCountryCode' },
    ];
    const timeSeriesGroups = [
      { name: 'summary', module: '总流量、带宽、请求数与 QPS', metrics: timeSeriesMetrics.filter(metric => ['traffic', 'requests'].includes(metric.name)) },
      { name: 'cache', module: '缓存命中率', metrics: timeSeriesMetrics.filter(metric => metric.name === 'cache') },
      { name: 'edge_status', module: '边缘状态码', metrics: timeSeriesMetrics.filter(metric => metric.name === 'edge_status') },
      { name: 'origin_status', module: '源站状态码', metrics: timeSeriesMetrics.filter(metric => metric.name === 'origin_status') },
    ];
    const tasks = [
      ...timeSeriesGroups.map(group => ({
        name: group.name,
        module: group.module,
        type: 'time_series',
        handler: () => esa.describeSiteTimeSeriesData(new Esa.DescribeSiteTimeSeriesDataRequest({
          ...common,
          fields: group.metrics.map(metric => new Esa.DescribeSiteTimeSeriesDataRequestFields({
            fieldName: metric.fieldName,
            dimension: [metric.dimension],
          })),
        })),
      })),
      {
        name: 'top',
        module: '流量排行指标',
        type: 'top',
        handler: () => esa.describeSiteTopData(new Esa.DescribeSiteTopDataRequest({
          ...common,
          limit: '100',
          fields: topMetrics.map(metric => new Esa.DescribeSiteTopDataRequestFields({
            fieldName: metric.fieldName,
            dimension: [metric.dimension],
          })),
        })),
      },
    ];
    const taskResults = await Promise.all(tasks.map(async task => {
      try {
        let body;
        for (let attempt = 0; attempt <= ESA_ANALYTICS_RETRY_COUNT; attempt += 1) {
          try {
            body = getBody(await paceEsaAnalyticsRequest(task.type, () => this.request(task.handler, 'esa')));
            break;
          } catch (error) {
            if (attempt >= ESA_ANALYTICS_RETRY_COUNT || !['rate_limited', 'timeout', 'network', 'unavailable'].includes(error && error.status)) throw error;
          }
        }
        return { ...task, body };
      } catch (error) {
        const normalized = normalizeError(error, 'esa');
        const failure = {
          accountId: Number(accountId),
          siteId,
          range: range.range,
          endpoint: task.type === 'time_series' ? 'DescribeSiteTimeSeriesData' : 'DescribeSiteTopData',
          module: task.module,
          errorCode: normalized.code,
          requestId: normalized.requestId || '',
          message: normalized.message,
          detail: normalized.detail || '',
        };
        Log.warn(`[aliyun][esa-traffic] ${JSON.stringify(failure)}`);
        return { ...task, error: normalized };
      }
    }));
    const available = taskResults.filter(result => result.body);
    if (!available.length) throw taskResults[0].error;
    const errors = taskResults.filter(result => result.error).map(result => ({
      module: result.module,
      endpoint: result.type === 'time_series' ? 'DescribeSiteTimeSeriesData' : 'DescribeSiteTopData',
      message: result.error.message,
      errorCode: result.error.code,
      requestId: result.error.requestId,
    }));
    const succeeded = name => !!taskResults.find(result => result.name === name)?.body;
    const body = name => taskResults.find(result => result.name === name)?.body || {};
    const timeBodies = taskResults.filter(result => result.type === 'time_series' && result.body).map(result => result.body);
    const rows = timeBodies.flatMap(item => item.data || []);
    const findRows = (field, dimension) => rows.filter(item => item.fieldName === field && item.dimensionName === dimension);
    const toPoints = dataRows => {
      const points = new Map();
      dataRows.forEach(item => (item.detailData || []).forEach(point => {
        const timestamp = point.timeStamp || '';
        points.set(timestamp, (points.get(timestamp) || 0) + finiteNumber(point.value));
      }));
      return Array.from(points, ([timestamp, value]) => ({ timestamp, value })).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    };
    const traffic = toPoints(findRows('Traffic', 'ALL'));
    const requests = toPoints(findRows('Requests', 'ALL'));
    const cacheRows = findRows('Requests', 'EdgeCacheStatus');
    const edgeStatusRows = findRows('Requests', 'EdgeResponseStatusCode');
    const originStatusRows = findRows('Requests', 'OriginResponseStatusCode');
    const sumRows = dataRows => dataRows.reduce((total, item) => total + (item.detailData || []).reduce((sum, point) => sum + finiteNumber(point.value), 0), 0);
    const trafficTotal = traffic.reduce((sum, point) => sum + point.value, 0);
    const requestTotal = requests.reduce((sum, point) => sum + point.value, 0);
    const cacheTotal = sumRows(cacheRows);
    const cacheHits = sumRows(cacheRows.filter(item => /hit/i.test(String(item.dimensionValue || '')) && !/miss/i.test(String(item.dimensionValue || ''))));
    const statusRate = (dataRows, prefix) => {
      const total = sumRows(dataRows);
      return total ? sumRows(dataRows.filter(item => String(item.dimensionValue || '').startsWith(prefix))) / total * 100 : 0;
    };
    const interval = finiteNumber(timeBodies.find(item => item.interval)?.interval, finiteNumber(range.interval, 300));
    const trend = mergeAnalyticsSeries({ traffic, requests }).map(point => ({
      ...point,
      bandwidth: point.traffic * 8 / interval,
      qps: point.requests / interval,
    }));
    const summary = {
      traffic: succeeded('summary') ? trafficTotal : null,
      requests: succeeded('summary') ? requestTotal : null,
      peak_bandwidth: succeeded('summary') ? Math.max(0, ...trend.map(point => point.bandwidth)) : null,
      peak_qps: succeeded('summary') ? Math.max(0, ...trend.map(point => point.qps)) : null,
      cache_hit_rate: cacheTotal ? cacheHits / cacheTotal * 100 : null,
      origin_traffic: null,
      origin_ratio: null,
      error_4xx_rate: succeeded('edge_status') ? statusRate(edgeStatusRows, '4') : null,
      error_5xx_rate: succeeded('edge_status') ? statusRate(edgeStatusRows, '5') : null,
      origin_5xx_rate: succeeded('origin_status') ? statusRate(originStatusRows, '5') : null,
    };
    const rankingRows = (name, limit = 10) => {
      const task = topMetrics.find(item => item.name === name);
      const item = (body('top').data || []).find(row => row.fieldName === task.fieldName && row.dimensionName === task.dimension) || {};
      return (item.detailData || [])
        .map(row => ({ name: String(row.dimensionValue || '--'), value: finiteNumber(row.value) }))
        .sort((a, b) => b.value - a.value)
        .slice(0, limit);
    };
    const data = {
      product: 'esa',
      range: { key: range.range, start_time: range.startTime, end_time: range.endTime, interval },
      summary,
      trend,
      rankings: {
        domains: rankingRows('domains', 10),
        urls: [],
        url_traffic: [],
        regions: rankingRows('regions'),
      },
      url_domains: rankingRows('domains', 100).map(item => item.name).filter(name => name && name !== '--'),
      alerts: buildAnalyticsAlerts(summary),
      errors,
      partial: errors.length > 0,
      update_time: now,
      sampling_rate: finiteNumber(available.map(item => item.body.samplingRate).find(Boolean), 100),
      requestId: available.map(item => item.body.requestId).find(Boolean) || '',
      cached: false,
    };
    return data;
  }

  cdnPoints(body, container, list) {
    return ((((body || {})[container] || {})[list]) || []).map(item => ({
      timestamp: item.timeStamp || '',
      value: finiteNumber(item.value),
      count: finiteNumber(item.accValue),
    })).filter(item => item.timestamp);
  }

  async getCdnTrafficAnalytics(accountId, options = {}) {
    const account = this.getAccount(accountId);
    const { cdn } = this.createClients(account);
    const range = normalizeAnalyticsRange(options);
    const domainName = options.domain_name ? this.normalizeCdnDomainName(options.domain_name) : '';
    const cacheKey = `traffic-analytics:cdn:${accountId}:${domainName || 'all'}:${range.startTime}:${range.endTime}:${range.interval}`;
    const now = Math.floor(Date.now() / 1000);
    if (options.force === true) listCache.delete(cacheKey);
    const cached = listCache.get(cacheKey);
    if (cached && now - cached.time < TRAFFIC_ANALYTICS_TTL) return { ...cached.data, cached: true };
    const request = { domainName: domainName || undefined, startTime: range.startTime, endTime: range.endTime, interval: range.interval };
    const tasks = [
      ['traffic', () => cdn.describeDomainTrafficData(new Cdn.DescribeDomainTrafficDataRequest(request))],
      ['bandwidth', () => cdn.describeDomainBpsData(new Cdn.DescribeDomainBpsDataRequest(request))],
      ['qps', () => cdn.describeDomainQpsData(new Cdn.DescribeDomainQpsDataRequest(request))],
      ['cache', () => cdn.describeDomainReqHitRateData(new Cdn.DescribeDomainReqHitRateDataRequest(request))],
      ['origin', () => cdn.describeDomainSrcTrafficData(new Cdn.DescribeDomainSrcTrafficDataRequest(request))],
      ['edge_status', () => cdn.describeDomainHttpCodeData(new Cdn.DescribeDomainHttpCodeDataRequest(request))],
      ['origin_status', () => cdn.describeDomainSrcHttpCodeData(new Cdn.DescribeDomainSrcHttpCodeDataRequest(request))],
      ...(domainName
        ? [
          ['ranking_urls', () => cdn.describeDomainTopUrlVisit(new Cdn.DescribeDomainTopUrlVisitRequest({ domainName, startTime: range.startTime, endTime: range.endTime, sortBy: 'visit' }))],
          ['ranking_url_traffic', () => cdn.describeDomainTopUrlVisit(new Cdn.DescribeDomainTopUrlVisitRequest({ domainName, startTime: range.startTime, endTime: range.endTime, sortBy: 'traf' }))],
        ]
        : [['ranking_domains', () => cdn.describeTopDomainsByFlow(new Cdn.DescribeTopDomainsByFlowRequest({ startTime: range.startTime, endTime: range.endTime, limit: 10 }))]]),
    ];
    const taskResults = await mapLimit(tasks, 3, async ([name, handler]) => {
      try {
        return { name, body: getBody(await this.request(handler, 'cdn', { retries: READ_RETRY_COUNT })) };
      } catch (error) {
        return { name, error: normalizeError(error, 'cdn') };
      }
    });
    const available = taskResults.filter(item => item.body);
    if (!available.length) throw taskResults[0].error;
    const body = name => taskResults.find(item => item.name === name)?.body || {};
    const errors = taskResults.filter(item => item.error).map(item => ({
      module: item.name,
      message: item.error.message,
      errorCode: item.error.code,
      requestId: item.error.requestId,
    }));
    const traffic = this.cdnPoints(body('traffic'), 'trafficDataPerInterval', 'dataModule');
    const bandwidth = this.cdnPoints(body('bandwidth'), 'bpsDataPerInterval', 'dataModule');
    const qps = this.cdnPoints(body('qps'), 'qpsDataInterval', 'dataModule');
    const cache = this.cdnPoints(body('cache'), 'reqHitRateInterval', 'dataModule');
    const origin = this.cdnPoints(body('origin'), 'srcTrafficDataPerInterval', 'dataModule');
    const edgeStatus = summarizeHttpCodes(((body('edge_status').httpCodeData || {}).usageData) || []);
    const originStatus = summarizeHttpCodes(((body('origin_status').httpCodeData || {}).usageData) || []);
    const sum = points => points.reduce((total, point) => total + point.value, 0);
    const average = points => points.length ? sum(points) / points.length : null;
    const trafficTotal = sum(traffic);
    const originTotal = sum(origin);
    const summary = {
      traffic: trafficTotal,
      requests: qps.reduce((total, point) => total + (point.count || point.value * finiteNumber(range.interval, 300)), 0),
      peak_bandwidth: Math.max(0, ...bandwidth.map(point => point.value)),
      peak_qps: Math.max(0, ...qps.map(point => point.value)),
      cache_hit_rate: average(cache),
      origin_traffic: originTotal,
      origin_ratio: trafficTotal ? originTotal / trafficTotal * 100 : null,
      error_4xx_rate: edgeStatus.error_4xx_rate,
      error_5xx_rate: edgeStatus.error_5xx_rate,
      origin_5xx_rate: originStatus.error_5xx_rate,
    };
    const mapUrlRanking = (name, valueField) => ((((body(name).allUrlList || {}).urlList) || []).map(item => ({
      name: item.urlDetail || '--',
      value: finiteNumber(item[valueField]),
      requests: finiteNumber(item.visitData),
      traffic: finiteNumber(item.flow),
    })).sort((a, b) => b.value - a.value).slice(0, 10));
    const rankings = domainName
      ? {
        domains: [{ name: domainName, value: trafficTotal }],
        urls: mapUrlRanking('ranking_urls', 'visitData'),
        url_traffic: mapUrlRanking('ranking_url_traffic', 'flow'),
        regions: [],
      }
      : {
        domains: ((((body('ranking_domains').topDomains || {}).topDomain) || []).map(item => ({ name: item.domainName || '--', value: finiteNumber(item.totalTraffic), requests: finiteNumber(item.totalAccess), peak_bandwidth: finiteNumber(item.maxBps) }))),
        urls: [],
        url_traffic: [],
        regions: [],
      };
    const data = {
      product: 'cdn',
      domain_name: domainName,
      range: { key: range.range, start_time: range.startTime, end_time: range.endTime, interval: finiteNumber(range.interval, 300) },
      summary,
      trend: mergeAnalyticsSeries({ traffic, bandwidth, qps, cache_hit_rate: cache, origin_traffic: origin }),
      rankings,
      alerts: buildAnalyticsAlerts(summary),
      errors,
      partial: errors.length > 0,
      update_time: now,
      sampling_rate: 100,
      requestId: available.map(item => item.body.requestId).find(Boolean) || '',
      cached: false,
    };
    listCache.set(cacheKey, { time: now, data });
    return data;
  }

  async listCdnDomains(accountId, options = {}, onProgress) {
    const account = this.getAccount(accountId);
    const { cdn } = this.createClients(account);
    const keyword = String(options.keyword || '').trim();
    const request = {
      pageNumber: Math.max(1, Number(options.page) || 1),
      pageSize: Math.min(500, Math.max(1, Number(options.page_size) || 50)),
      checkDomainShow: true,
    };
    if (keyword) {
      request.domainName = keyword;
      request.domainSearchType = 'fuzzy_match';
    }
    if (options.status && options.status !== 'all') request.domainStatus = String(options.status);
    let body;
    try {
      body = getBody(await this.request(() => cdn.describeUserDomains(new Cdn.DescribeUserDomainsRequest(request)), 'cdn'));
    } catch (error) {
      if (isCdnNotOpenedError(error)) {
        this.updateResourceCount(accountId, 'cdn_count', 0, 'not_opened');
        return { data: [], total: 0, page: request.pageNumber, page_size: request.pageSize, status: 'not_opened', requestId: getRequestId(error) };
      }
      throw error;
    }
    const domains = (((body.domains || {}).pageData) || []).map(item => ({
        domain_id: String(item.domainId || ''),
        domain_name: item.domainName || '',
        cname: item.cname || '',
        cdn_type: item.cdnType || '',
        coverage: item.coverage || '',
        status: item.domainStatus || '',
        ssl_enabled: String(item.sslProtocol || '').toLowerCase() === 'on',
        description: item.description || '',
        sources: (((item.sources || {}).source) || []).map(source => ({
          type: source.type || '',
          content: source.content || '',
          port: Number(source.port || 0),
          priority: Number(source.priority || 20),
          weight: Number(source.weight || 10),
        })),
        create_time: item.gmtCreated || '',
        update_time: item.gmtModified || '',
      }));
    if (typeof onProgress === 'function') onProgress({ data: domains.map(item => ({ ...item, access_status: 'checking', access_error: '' })), total: Number(body.totalCount || 0), page: Number(body.pageNumber || request.pageNumber), page_size: Number(body.pageSize || request.pageSize), status: 'active', loading: true });
    let cnameChecks = [];
    if (domains.length) {
      const domainBatches = [];
      const domainNames = domains.map(item => item.domain_name);
      for (let index = 0; index < domainNames.length; index += 30) {
        domainBatches.push(domainNames.slice(index, index + 30));
      }
      const cnameResults = await Promise.allSettled(domainBatches.map(names => this.request(() => cdn.describeDomainCname(new Cdn.DescribeDomainCnameRequest({
        domainName: names.join(','),
      })), 'cdn')));
      cnameChecks = cnameResults.flatMap(result => result.status === 'fulfilled'
        ? (((getBody(result.value).cnameDatas || {}).data) || [])
        : []);
    }
    const cnameCheckMap = new Map(cnameChecks.map(item => [String(item.domain || '').toLowerCase(), item]));
    domains.forEach(domain => {
      const check = cnameCheckMap.get(domain.domain_name.toLowerCase());
      const passed = String((check && check.passed) || '').toLowerCase();
      domain.access_status = passed === 'true' ? 'connected' : (passed === 'false' ? 'not_connected' : (passed === 'timeout' ? 'timeout' : 'unknown'));
      domain.access_error = check && check.errMsg || '';
    });
    const result = {
      data: domains,
      total: Number(body.totalCount || 0),
      page: Number(body.pageNumber || request.pageNumber),
      page_size: Number(body.pageSize || request.pageSize),
      status: 'active',
      requestId: body.requestId || '',
    };
    if (!keyword && (!options.status || options.status === 'all')) this.updateResourceCount(accountId, 'cdn_count', result.total);
    return result;
  }

  normalizeCdnDomainName(domainName) {
    const value = String(domainName || '').trim().toLowerCase();
    if (!value || value.length > 253 || !/^(\*\.)?[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(value)) {
      throw new AliyunServiceError('CDN 域名格式不正确', 'InvalidDomainName');
    }
    return value;
  }

  normalizeCdnDomainNames(domainNames) {
    const names = unique((Array.isArray(domainNames) ? domainNames : []).map(item => this.normalizeCdnDomainName(item)));
    if (!names.length) throw new AliyunServiceError('请先选择 CDN 域名', 'DomainRequired');
    if (names.length > 50) throw new AliyunServiceError('单次最多操作 50 个 CDN 域名', 'TooManyDomains');
    return names;
  }

  normalizeCdnSources(sources) {
    const rows = Array.isArray(sources) ? sources : [];
    if (!rows.length) throw new AliyunServiceError('至少需要一个源站', 'SourceRequired');
    if (rows.length > 20) throw new AliyunServiceError('单个域名最多配置 20 个源站', 'TooManySources');
    return rows.map(source => {
      const type = String(source.type || '').trim();
      const content = String(source.content || '').trim();
      const port = Number(source.port || 80);
      const priority = Number(source.priority === undefined ? 20 : source.priority);
      const weight = Number(source.weight === undefined ? 10 : source.weight);
      if (!['ipaddr', 'domain', 'oss'].includes(type)) throw new AliyunServiceError('源站类型不正确', 'InvalidSourceType');
      if (!content) throw new AliyunServiceError('源站地址不能为空', 'SourceRequired');
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new AliyunServiceError('源站端口必须为 1 到 65535', 'InvalidSourcePort');
      if (!Number.isInteger(priority) || priority < 0 || priority > 100) throw new AliyunServiceError('源站优先级必须为 0 到 100', 'InvalidSourcePriority');
      if (!Number.isInteger(weight) || weight < 0 || weight > 100) throw new AliyunServiceError('源站权重必须为 0 到 100', 'InvalidSourceWeight');
      return { type, content, port, priority: String(priority), weight: String(weight) };
    });
  }

  async updateCdnDomain(accountId, data) {
    const account = this.getAccount(accountId);
    const { cdn } = this.createClients(account);
    const domainName = this.normalizeCdnDomainName(data.domain_name);
    const sources = this.normalizeCdnSources(data.sources);
    const body = getBody(await this.request(() => cdn.modifyCdnDomain(new Cdn.ModifyCdnDomainRequest({
      domainName,
      sources: JSON.stringify(sources),
    })), 'cdn'));
    return { domain_name: domainName, requestId: body.requestId || '' };
  }

  async getCdnHttpsConfiguration(accountId, data = {}) {
    const { cdn } = this.createClients(this.getAccount(accountId));
    const domainName = this.normalizeCdnDomainName(data.domain_name);
    const [details, config, certs] = await Promise.all([
      this.request(() => cdn.describeCdnDomainDetail(new Cdn.DescribeCdnDomainDetailRequest({ domainName })), 'cdn'),
      this.request(() => cdn.describeCdnDomainConfigs(new Cdn.DescribeCdnDomainConfigsRequest({ domainName, functionNames: 'https_force,http_force' })), 'cdn'),
      this.request(() => cdn.describeDomainCertificateInfo(new Cdn.DescribeDomainCertificateInfoRequest({ domainName })), 'cdn'),
    ]);
    const configs = getBody(config).domainConfigs?.domainConfig || [];
    const globalConfigs = configs.filter(item => !item.parentId || ['0', '-1'].includes(String(item.parentId)));
    const https = globalConfigs.filter(item => item.functionName === 'https_force');
    const http = globalConfigs.filter(item => item.functionName === 'http_force');
    const args = Object.fromEntries((https[0]?.functionArgs?.functionArg || []).map(item => [item.argName, item.argValue]));
    const certificates = (getBody(certs).certInfos?.certInfo || []).map(item => ({ name: item.certName || '', domain: item.certDomainName || '', not_before: item.certStartTime || '', not_after: item.certExpireTime || '', issuer: item.certOrg || '', status: item.status || '' }));
    const httpsEnabled = getBody(details).getDomainDetailModel?.serverCertificateStatus === 'on';
    const valid = certificates.some(item => Date.parse(item.not_before) <= Date.now() && Date.parse(item.not_after) > Date.now());
    return { enabled: args.enable === 'on', code: args.https_rewrite || '301', config_id: https[0]?.configId || '', https_enabled: httpsEnabled,
      can_enable: httpsEnabled && valid, http_conflict: configs.some(item => item.functionName === 'http_force'), http_configs: http,
      certificates, rule_count: configs.length - globalConfigs.length, read_only: https.length > 1 || http.length > 1,
      notice: https.length > 1 || http.length > 1 ? '存在多条全局跳转配置，请先在阿里云控制台核对。' : '' };
  }

  async uploadCdnCertificate(accountId, data = {}) {
    const { cdn } = this.createClients(this.getAccount(accountId));
    const domainName = this.normalizeCdnDomainName(data.domain_name);
    const { name, certificate, privateKey } = this.normalizeEdgeCertificate(data, 'cdn', domainName);
    const body = getBody(await this.requestCertificateUpload(() => cdn.setCdnDomainSSLCertificate(new Cdn.SetCdnDomainSSLCertificateRequest({
      domainName, certType: 'upload', certName: name, SSLProtocol: 'on', SSLPub: certificate, SSLPri: privateKey,
    })), 'cdn'));
    this.clearResourceCache(accountId, 'cdn');
    return { name, requestId: body.requestId || '' };
  }

  async setCdnHttpsConfiguration(accountId, data = {}) {
    if (typeof data.enabled !== 'boolean' || !['301', '308'].includes(String(data.code))) throw new AliyunServiceError('HTTPS 开关或跳转码不正确', 'InvalidHttpsConfiguration');
    const current = await this.getCdnHttpsConfiguration(accountId, data);
    if (current.read_only) throw new AliyunServiceError(current.notice, 'AmbiguousHttpsConfiguration');
    if (data.enabled && !current.can_enable) throw new AliyunServiceError('请先上传有效证书并开启 HTTPS，再开启强制 HTTPS', 'HttpsCertificateRequired');
    if (data.enabled && current.http_conflict && (!data.replace_http_force || !current.http_configs.length || current.rule_count)) {
      throw new AliyunServiceError('存在强制 HTTP 配置；请确认替换，条件规则请先在阿里云控制台处理', 'HttpForceConflict');
    }
    if (!data.enabled && !current.config_id) return { requestId: '' };
    const { cdn } = this.createClients(this.getAccount(accountId));
    const domainName = this.normalizeCdnDomainName(data.domain_name);
    let removed = false;
    if (data.enabled && current.http_conflict) {
      await this.request(() => cdn.deleteSpecificConfig(new Cdn.DeleteSpecificConfigRequest({ domainName, configId: current.http_configs.map(item => item.configId).join(',') })), 'cdn');
      removed = true;
    }
    try {
      const body = getBody(await this.request(() => cdn.batchSetCdnDomainConfig(new Cdn.BatchSetCdnDomainConfigRequest({ domainNames: domainName,
        functions: JSON.stringify([{ functionName: 'https_force', ...(current.config_id ? { ConfigId: current.config_id } : {}), functionArgs: [
          { argName: 'enable', argValue: data.enabled ? 'on' : 'off' }, { argName: 'https_rewrite', argValue: String(data.code) },
        ] }]),
      })), 'cdn'));
      return { requestId: body.requestId || '' };
    } catch (error) {
      if (removed) {
        try {
          await this.request(() => cdn.batchSetCdnDomainConfig(new Cdn.BatchSetCdnDomainConfigRequest({ domainNames: domainName,
            functions: JSON.stringify(current.http_configs.map(item => ({ functionName: 'http_force', functionArgs: item.functionArgs.functionArg }))),
          })), 'cdn');
        } catch { throw new AliyunServiceError('强制 HTTPS 配置失败，原强制 HTTP 配置未能恢复，请立即到阿里云控制台核对', 'HttpsConfigurationRestoreFailed'); }
      }
      throw error;
    }
  }

  async ensureCdnDomainDeletable(cdn, domainName) {
    const body = getBody(await this.request(() => cdn.describeCdnDomainDetail(new Cdn.DescribeCdnDomainDetailRequest({ domainName })), 'cdn'));
    const detail = body.getDomainDetailModel || {};
    if (String(detail.domainStatus || '').toLowerCase() !== 'offline') {
      throw new AliyunServiceError('运行中的 CDN 域名不能删除，请先停用后再删除', 'CdnDomainMustBeOffline', body.requestId);
    }
  }

  async deleteCdnDomain(accountId, domainName) {
    const account = this.getAccount(accountId);
    const { cdn } = this.createClients(account);
    const normalizedName = this.normalizeCdnDomainName(domainName);
    await this.ensureCdnDomainDeletable(cdn, normalizedName);
    const body = getBody(await this.request(() => cdn.deleteCdnDomain(new Cdn.DeleteCdnDomainRequest({ domainName: normalizedName })), 'cdn'));
    this.clearResourceCache(accountId, 'cdn');
    return { domain_name: normalizedName, requestId: body.requestId || '' };
  }

  async batchCdnDomainAction(accountId, domainNames, action) {
    const names = this.normalizeCdnDomainNames(domainNames);
    if (!['start', 'stop', 'delete'].includes(action)) throw new AliyunServiceError('不支持的 CDN 批量操作', 'InvalidBatchAction');
    const account = this.getAccount(accountId);
    const { cdn } = this.createClients(account);
    if (action !== 'delete') {
      const Request = action === 'start' ? Cdn.BatchStartCdnDomainRequest : Cdn.BatchStopCdnDomainRequest;
      const method = action === 'start' ? 'batchStartCdnDomain' : 'batchStopCdnDomain';
      const body = getBody(await this.request(() => cdn[method](new Request({ domainNames: names.join(',') })), 'cdn'));
      return { success_count: names.length, failure_count: 0, failures: [], requestId: body.requestId || '' };
    }
    const results = await mapLimit(names, MAX_REGION_CONCURRENCY, async domainName => {
      try {
        await this.ensureCdnDomainDeletable(cdn, domainName);
        await this.request(() => cdn.deleteCdnDomain(new Cdn.DeleteCdnDomainRequest({ domainName })), 'cdn');
        return { domain_name: domainName, success: true };
      } catch (error) {
        const normalized = normalizeError(error, 'cdn');
        return { domain_name: domainName, success: false, message: normalized.message, errorCode: normalized.code, requestId: normalized.requestId };
      }
    });
    this.clearResourceCache(accountId, 'cdn');
    return {
      success_count: results.filter(item => item.success).length,
      failure_count: results.filter(item => !item.success).length,
      failures: results.filter(item => !item.success),
    };
  }

  async listCdnOperationLogs(accountId, options = {}) {
    const account = this.getAccount(accountId);
    const { actionTrail } = this.createClients(account);
    const domainName = String(options.domain_name || '').trim().toLowerCase();
    if (domainName) this.normalizeCdnDomainName(domainName);
    const lookupAttribute = [new ActionTrail.LookupEventsRequestLookupAttribute({ key: 'EventRW', value: 'Write' })];
    lookupAttribute.push(new ActionTrail.LookupEventsRequestLookupAttribute({
      key: domainName ? 'ResourceName' : 'ServiceName',
      value: domainName || 'Cdn',
    }));
    const request = {
      direction: 'BACKWARD',
      maxResults: String(Math.min(50, Math.max(1, Number(options.page_size) || 20))),
      lookupAttribute,
    };
    const nextToken = String(options.next_token || '').trim();
    if (nextToken) request.nextToken = nextToken;
    const body = getBody(await this.request(() => actionTrail.lookupEvents(new ActionTrail.LookupEventsRequest(request)), 'cdn'));
    return {
      data: (body.events || []).filter(event => !domainName || String(event.serviceName || '').toLowerCase() === 'cdn').map(event => {
        let eventData = event;
        const rawEventJson = event.eventJson || event.EventJson;
        if (typeof rawEventJson === 'string') {
          try {
            const parsedEvent = JSON.parse(rawEventJson);
            if (parsedEvent && typeof parsedEvent === 'object' && !Array.isArray(parsedEvent)) {
              eventData = { ...event, ...parsedEvent };
            }
          } catch (_error) {}
        }
        const rawRequestParameters = eventData.requestParameters || eventData.RequestParameters;
        let requestParameters = rawRequestParameters && typeof rawRequestParameters === 'object' ? rawRequestParameters : {};
        if (typeof rawRequestParameters === 'string') {
          try { requestParameters = JSON.parse(rawRequestParameters); } catch (_error) { requestParameters = {}; }
        }
        const resources = Array.isArray(eventData.referencedResources)
          ? eventData.referencedResources
          : (Array.isArray(eventData.ReferencedResources) ? eventData.ReferencedResources : []);
        const resourceNames = unique([
          requestParameters.domainName,
          requestParameters.DomainName,
          ...(String(requestParameters.domainNames || requestParameters.DomainNames || '').split(',')),
          eventData.resourceName,
          eventData.ResourceName,
          ...resources.map(item => item && (item.resourceName || item.ResourceName || item.name || item.Name)),
        ].map(item => String(item || '').trim()));
        const identity = eventData.userIdentity && typeof eventData.userIdentity === 'object' ? eventData.userIdentity : {};
        return {
          event_id: eventData.eventId || '',
          event_name: eventData.eventName || '',
          event_time: eventData.eventTime || '',
          domains: resourceNames,
          operator: identity.userName || identity.principalId || identity.accountId || identity.type || '',
          access_key_id: identity.accessKeyId ? `${String(identity.accessKeyId).slice(0, 5)}****${String(identity.accessKeyId).slice(-4)}` : '',
          source_ip: eventData.sourceIpAddress || '',
          region_id: eventData.regionId || '',
          request_id: eventData.requestId || '',
          success: !eventData.errorCode,
          error_code: eventData.errorCode || '',
          error_message: eventData.errorMessage || '',
        };
      }),
      next_token: body.nextToken || '',
      requestId: body.requestId || '',
    };
  }

  async listRecords(accountId, options = {}) {
    const domainName = String(options.domain_name || '').trim();
    if (!domainName) throw new AliyunServiceError('请选择域名', 'DomainRequired');
    const account = this.getAccount(accountId);
    const keyword = String(options.keyword || '').trim();
    if (options.force === true && !keyword) this.clearRecordSearchCache(accountId);
    const type = options.type && options.type !== 'all' ? String(options.type).toUpperCase() : '';
    if (keyword && !['host', 'value'].includes(options.search_field)) {
      const cacheKey = `record-search:${accountId}:dns:${JSON.stringify([domainName, type, keyword.toLowerCase()])}`;
      const result = await this.cachedRecordSearch(cacheKey, async () => {
        // 两个查询分别匹配主机名和记录值，按 OR 合并；同时传两个条件会变成 AND。
        const matches = await Promise.all(['host', 'value'].map(searchField => collectRecordPages(page => this.listRecords(accountId, {
          domain_name: domainName, keyword: searchField === 'host' ? dnsHostKeyword(keyword, domainName) : keyword,
          type: type || 'all', search_field: searchField, page, page_size: 500,
        }))));
        const merged = new Map();
        matches.forEach(match => match.data.forEach(record => merged.set(String(record.record_id), record)));
        return { data: [...merged.values()], requestId: matches[0].requestId || matches[1].requestId };
      }, options.force === true);
      return recordSearchPage(result, options, keyword.toLowerCase(), domainName);
    }
    const { dns } = this.createClients(account);
    const request = {
      domainName,
      pageNumber: Math.max(1, Number(options.page) || 1),
      pageSize: Math.min(500, Math.max(1, Number(options.page_size) || 20)),
      lang: 'zh',
    };
    if (type) request.type = type;
    if (type || keyword) request.searchMode = 'ADVANCED';
    if (keyword) request[options.search_field === 'value' ? 'valueKeyWord' : 'RRKeyWord'] = keyword;
    const response = await this.request(() => dns.describeDomainRecords(new AliDns.DescribeDomainRecordsRequest(request)), 'domain');
    const body = getBody(response);
    return {
      data: ((body.domainRecords || {}).record || []).map(item => ({
        record_id: item.recordId,
        domain_name: item.domainName,
        rr: item.RR,
        type: item.type,
        value: item.value,
        ttl: Number(item.TTL || 0),
        line: item.line || 'default',
        priority: Number(item.priority || 0),
        status: normalizeRecordStatus(item.status),
        locked: !!item.locked,
      })),
      total: Number(body.totalCount || 0),
      page: Number(body.pageNumber || options.page || 1),
      page_size: Number(body.pageSize || options.page_size || 20),
      requestId: body.requestId || '',
    };
  }

  async listRecordLines(accountId, domainName) {
    const account = this.getAccount(accountId);
    const { dns } = this.createClients(account);
    const response = await this.request(() => dns.describeSupportLines(new AliDns.DescribeSupportLinesRequest({
      domainName: String(domainName || ''),
      lang: 'zh',
    })), 'domain');
    return ((getBody(response).recordLines || {}).recordLine || []).map(item => ({
      code: item.lineCode || item.lineName || 'default',
      name: item.lineDisplayName || item.lineName || item.lineCode || '默认',
    }));
  }

  async listRecordLogs(accountId, options = {}) {
    const domainName = String(options.domain_name || '').trim();
    if (!domainName) throw new AliyunServiceError('请选择域名', 'DomainRequired');
    const account = this.getAccount(accountId);
    const { dns } = this.createClients(account);
    const response = await this.request(() => dns.describeRecordLogs(new AliDns.DescribeRecordLogsRequest({
      domainName,
      pageNumber: Math.max(1, Number(options.page) || 1),
      pageSize: Math.min(100, Math.max(1, Number(options.page_size) || 20)),
      keyWord: String(options.keyword || ''),
      lang: 'zh',
    })), 'domain');
    const body = getBody(response);
    return {
      data: ((body.recordLogs || {}).recordLog || []).map(item => ({
        action: item.action || '',
        action_time: item.actionTime || '',
        action_timestamp: Number(item.actionTimestamp || 0),
        client_ip: item.clientIp || '',
        message: item.message || '',
      })),
      total: Number(body.totalCount || 0),
      page: Number(body.pageNumber || options.page || 1),
      page_size: Number(body.pageSize || options.page_size || 20),
      requestId: body.requestId || '',
    };
  }

  validateRecord(data, requireId = false) {
    const result = {
      domainName: String(data.domain_name || '').trim(),
      recordId: String(data.record_id || '').trim(),
      RR: String(data.rr || '').replace(/\s+/g, ''),
      type: String(data.type || '').trim().toUpperCase(),
      value: String(data.value || '').replace(/\s+/g, ''),
      TTL: Number(data.ttl) || 600,
      line: String(data.line || 'default'),
      lang: 'zh',
    };
    if (!result.domainName || !result.RR || !result.type || !result.value) {
      throw new AliyunServiceError('域名、主机记录、记录类型和记录值不能为空', 'InvalidRecord');
    }
    if (requireId && !result.recordId) throw new AliyunServiceError('解析记录 ID 不能为空', 'RecordIdRequired');
    if (result.type === 'MX') {
      result.priority = Number(data.priority);
      if (!Number.isInteger(result.priority) || result.priority < 1 || result.priority > 50) {
        throw new AliyunServiceError('MX 优先级必须是 1 到 50 之间的整数', 'InvalidPriority');
      }
    }
    return result;
  }

  async addRecord(accountId, data) {
    const account = this.getAccount(accountId);
    const record = this.validateRecord(data);
    delete record.recordId;
    const body = getBody(await this.request(() => this.createClients(account).dns.addDomainRecord(new AliDns.AddDomainRecordRequest(record)), 'domain'));
    this.clearResourceCache(accountId, 'domain');
    return { record_id: body.recordId, requestId: body.requestId || '' };
  }

  async updateRecord(accountId, data) {
    const account = this.getAccount(accountId);
    const record = this.validateRecord(data, true);
    delete record.domainName;
    const body = getBody(await this.request(() => this.createClients(account).dns.updateDomainRecord(new AliDns.UpdateDomainRecordRequest(record)), 'domain'));
    this.clearResourceCache(accountId, 'domain');
    return { record_id: body.recordId, requestId: body.requestId || '' };
  }

  async deleteRecord(accountId, recordId) {
    const account = this.getAccount(accountId);
    const id = String(recordId || '').trim();
    if (!id) throw new AliyunServiceError('解析记录 ID 不能为空', 'RecordIdRequired');
    const body = getBody(await this.request(() => this.createClients(account).dns.deleteDomainRecord(new AliDns.DeleteDomainRecordRequest({ recordId: id, lang: 'zh' })), 'domain'));
    this.clearResourceCache(accountId, 'domain');
    return { record_id: body.recordId, requestId: body.requestId || '' };
  }

  async setRecordStatus(accountId, recordId, status) {
    const account = this.getAccount(accountId);
    const id = String(recordId || '').trim();
    if (!id) throw new AliyunServiceError('解析记录 ID 不能为空', 'RecordIdRequired');
    const normalizedStatus = normalizeRecordStatus(status);
    if (!['Enable', 'Disable'].includes(normalizedStatus)) throw new AliyunServiceError('解析状态不正确', 'InvalidStatus');
    const body = getBody(await this.request(() => this.createClients(account).dns.setDomainRecordStatus(new AliDns.SetDomainRecordStatusRequest({
      recordId: id,
      status: normalizedStatus,
      lang: 'zh',
    })), 'domain'));
    this.clearResourceCache(accountId, 'domain');
    return { record_id: body.recordId, status: normalizeRecordStatus(body.status || normalizedStatus), requestId: body.requestId || '' };
  }

  normalizeRecordIds(recordIds) {
    const ids = unique((Array.isArray(recordIds) ? recordIds : []).map(item => String(item || '').trim()));
    if (!ids.length) throw new AliyunServiceError('请先选择解析记录', 'RecordRequired');
    if (ids.length > 100) throw new AliyunServiceError('单次最多操作 100 条解析记录', 'TooManyRecords');
    return ids;
  }

  async batchRecordAction(accountId, recordIds, action) {
    const ids = this.normalizeRecordIds(recordIds);
    if (!['disable', 'delete'].includes(action)) throw new AliyunServiceError('不支持的批量操作', 'InvalidBatchAction');
    const results = await mapLimit(ids, MAX_REGION_CONCURRENCY, async recordId => {
      try {
        if (action === 'disable') await this.setRecordStatus(accountId, recordId, 'Disable');
        else await this.deleteRecord(accountId, recordId);
        return { record_id: recordId, success: true };
      } catch (error) {
        const normalized = normalizeError(error, 'domain');
        return { record_id: recordId, success: false, message: normalized.message, errorCode: normalized.code, requestId: normalized.requestId };
      }
    });
    return {
      success_count: results.filter(item => item.success).length,
      failure_count: results.filter(item => !item.success).length,
      failures: results.filter(item => !item.success),
    };
  }

  async batchEsaRecordAction(accountId, recordIds, action) {
    const ids = this.normalizeRecordIds(recordIds);
    if (!['disable_proxy', 'delete'].includes(action)) throw new AliyunServiceError('不支持的批量操作', 'InvalidBatchAction');
    const results = await mapLimit(ids, MAX_REGION_CONCURRENCY, async recordId => {
      try {
        if (action === 'delete') await this.deleteEsaRecord(accountId, recordId);
        else await this.setEsaRecordProxy(accountId, recordId, false);
        return { record_id: recordId, success: true };
      } catch (error) {
        const normalized = normalizeError(error, 'esa');
        return { record_id: recordId, success: false, message: normalized.message, errorCode: normalized.code, requestId: normalized.requestId };
      }
    });
    return {
      success_count: results.filter(item => item.success).length,
      failure_count: results.filter(item => !item.success).length,
      failures: results.filter(item => !item.success),
    };
  }

  async prepareEcsTerminal(accountId, instanceId, regionId, title) {
    const account = this.getAccount(accountId);
    if (!instanceId || !regionId) throw new AliyunServiceError('实例 ID 和地域不能为空', 'InvalidInstance');
    return {
      transport: 'aliyun-session',
      account_id: account.account_id,
      instance_id: String(instanceId),
      region_id: String(regionId),
      title: String(title || instanceId),
      host: String(instanceId),
      os_type: 'Linux',
      source: 'aliyun-ecs',
    };
  }

  async preflightEcsTerminal(accountId, instanceId, regionId) {
    const account = this.getAccount(accountId);
    const { ecs } = this.createClients(account, regionId);
    const instanceBody = getBody(await this.request(() => ecs.describeInstances(new Ecs.DescribeInstancesRequest({
      regionId,
      instanceIds: JSON.stringify([instanceId]),
      pageNumber: 1,
      pageSize: 10,
    })), 'server'));
    const instance = ((instanceBody.instances || {}).instance || [])[0];
    if (!instance) throw new AliyunServiceError('指定 ECS 实例不存在或当前 AccessKey 无权访问', 'InstanceNotFound', instanceBody.requestId);
    if (instance.status !== 'Running') throw new AliyunServiceError('ECS 实例未处于运行状态，无法打开会话终端', 'InstanceNotRunning', instanceBody.requestId);

    const assistantBody = getBody(await this.request(() => ecs.describeCloudAssistantStatus(new Ecs.DescribeCloudAssistantStatusRequest({
      regionId,
      instanceId: [instanceId],
    })), 'server'));
    const assistant = ((assistantBody.instanceCloudAssistantStatusSet || {}).instanceCloudAssistantStatus || [])[0];
    const assistantStatus = String(assistant && assistant.cloudAssistantStatus || '').toLowerCase();
    if (!assistant || !['true', 'online'].includes(assistantStatus)) {
      throw new AliyunServiceError('云助手 Agent 未安装或不在线，请先在阿里云控制台处理', 'CloudAssistantOffline', assistantBody.requestId);
    }
    if (assistant.supportSessionManager === false) {
      throw new AliyunServiceError('当前云助手 Agent 版本不支持会话管理，请先升级 Agent', 'SessionManagerUnsupported', assistantBody.requestId);
    }

    const settingsBody = getBody(await this.request(() => ecs.describeCloudAssistantSettings(new Ecs.DescribeCloudAssistantSettingsRequest({
      regionId,
      settingType: ['SessionManagerConfig'],
    })), 'server'));
    if (!settingsBody.sessionManagerConfig || settingsBody.sessionManagerConfig.sessionManagerEnabled !== true) {
      throw new AliyunServiceError('阿里云会话管理尚未开启，请前往 ECS 云助手设置中开启', 'SessionManagerDisabled', settingsBody.requestId);
    }
    return { instance, assistant };
  }

  async openSwasWorkbench(accountId, instanceId, regionId) {
    const account = this.getAccount(accountId);
    const { shell } = require('electron');
    const regions = await this.getRegions(account, 'swas');
    const region = regions.find(item => item.region_id === String(regionId));
    const swas = this.createSwasClient(account, regionId, region && region.endpoint);
    const body = getBody(await this.request(() => swas.loginInstance(new Swas.LoginInstanceRequest({
      instanceId: String(instanceId || ''),
      regionId: String(regionId || ''),
    })), 'server'));
    let url;
    try {
      url = new URL(body.redirectUrl);
    } catch (_error) {
      throw new AliyunServiceError('阿里云返回的 Workbench 地址无效', 'InvalidWorkbenchUrl', body.requestId);
    }
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || (host !== 'ecs-workbench.aliyun.com' && !host.endsWith('.ecs-workbench.aliyun.com'))) {
      throw new AliyunServiceError('已阻止打开非阿里云官方的 Workbench 地址', 'UnsafeWorkbenchUrl', body.requestId);
    }
    await shell.openExternal(url.toString());
    return { opened: true, requestId: body.requestId || '' };
  }

  clearAccountCache(accountId) {
    summaryRequests.delete(Number(accountId) || 0);
    serverListRequests.delete(Number(accountId) || 0);
    this.clearRecordSearchCache(accountId);
    for (const key of serverTrafficCache.keys()) {
      if (key.startsWith(`${accountId}:`)) serverTrafficCache.delete(key);
    }
    for (const key of serverTrafficProfiles.keys()) {
      if (key.startsWith(`${accountId}:`)) serverTrafficProfiles.delete(key);
    }
    listCache.delete(`servers:${accountId}`);
    listCache.delete(`oss-buckets:${accountId}`);
    ossBucketRequests.delete(`oss-buckets:${accountId}`);
    this.clearOssObjectCache(accountId);
    listCache.delete(`registered-domains:${accountId}`);
    registeredDomainRequests.delete(`registered-domains:${accountId}`);
    for (const key of listCache.keys()) {
      if (key.startsWith(`esa-capabilities:${accountId}:`)) listCache.delete(key);
      if (key.startsWith(`oss-traffic:${accountId}:`)) listCache.delete(key);
      if (key.startsWith(`traffic-analytics:esa:${accountId}:`) || key.startsWith(`esa-url-rankings:${accountId}:`)) listCache.delete(key);
      if (key.startsWith(`traffic-analytics:cdn:${accountId}:`)) listCache.delete(key);
    }
    for (const key of regionCache.keys()) {
      if (key.startsWith(`${accountId}:`)) regionCache.delete(key);
    }
    for (const key of regionRequests.keys()) {
      if (key.startsWith(`${accountId}:`)) regionRequests.delete(key);
    }
    for (const key of resourceRegionCache.keys()) {
      if (key.startsWith(`${accountId}:`)) resourceRegionCache.delete(key);
    }
  }

  clearResourceCache(accountId, resource) {
    this.markSummaryResourceChanged(accountId, resource);
    if (resource === 'domain' || resource === 'esa') this.clearRecordSearchCache(accountId);
    if (resource === 'oss') {
      listCache.delete(`oss-buckets:${accountId}`);
      ossBucketRequests.delete(`oss-buckets:${accountId}`);
      this.clearOssObjectCache(accountId);
    }
    for (const key of listCache.keys()) {
      if (resource === 'oss' && key.startsWith(`oss-traffic:${accountId}:`)) listCache.delete(key);
      if (resource === 'esa' && (key.startsWith(`esa-capabilities:${accountId}:`) || key.startsWith(`traffic-analytics:esa:${accountId}:`) || key.startsWith(`esa-url-rankings:${accountId}:`))) listCache.delete(key);
      if (resource === 'cdn' && key.startsWith(`traffic-analytics:cdn:${accountId}:`)) listCache.delete(key);
    }
  }

  clearOssObjectCache(accountId, bucket = '') {
    const prefix = `oss-objects:${accountId}:${bucket ? encodeURIComponent(bucket) + ':' : ''}`;
    for (const map of [listCache, ossObjectRequests]) {
      for (const key of map.keys()) if (key.startsWith(prefix)) map.delete(key);
    }
  }
}

module.exports = {
  aliyunService: new AliyunService(),
  AliyunServiceError,
  normalizeError,
  SUMMARY_TTL,
};
