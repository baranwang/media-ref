import { createFileRoute } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { docsMdxComponents } from "#/components/docs/mdx-components";
import { TopNav } from "#/components/top-nav";

// Same typography as the docs pages.
const { h2: H2, h3: H3, ul: Ul, a: A } = docsMdxComponents;

const EFFECTIVE_DATE = "2026-12-09";
const ISSUES_URL = "https://github.com/baranwang/media-ref/issues";
const DESCRIPTION = "MediaRef 网站、API 与 iOS App 收集哪些数据、怎么用、存多久。";

export const Route = createFileRoute("/privacy")({
  head: () => ({
    meta: [{ title: "隐私政策 · MediaRef" }, { name: "description", content: DESCRIPTION }],
  }),
  component: PrivacyPage,
});

function PrivacyPage() {
  return (
    <>
      <TopNav />
      <main className="container max-w-3xl pt-10 pb-20">
        <header className="flex flex-col gap-2 border-b border-border pb-6">
          <h1 className="text-2xl font-bold tracking-tight text-foreground">隐私政策</h1>
          <p className="text-sm leading-6 text-muted-foreground">
            生效日期：{EFFECTIVE_DATE} ·{" "}
            <a href="#english" className="underline underline-offset-4 hover:text-foreground">
              English
            </a>
          </p>
        </header>
        <div className="mt-6 flex flex-col gap-4 text-sm leading-6 text-muted-foreground">
          <Chinese />
          <hr className="my-6 border-border" />
          <English />
        </div>
      </main>
    </>
  );
}

function Chinese() {
  return (
    <>
      <p>
        MediaRef（mediaref.org 网站、api.mediaref.org 接口和 MediaRef iOS App）由 BARANWANG LTD
        运营。本政策说明我们收集哪些数据、用来做什么、交给了谁、保存多久。我们不卖数据，不做广告，也不做跨应用追踪。
      </p>

      <H2 id="ios-app">iOS App</H2>
      <Ul>
        <li>
          <Strong>没有账号。</Strong>App
          不要求、也不提供登录，不收集姓名、邮箱、通讯录、位置或设备标识符。
        </li>
        <li>
          <Strong>只存在你手机里的数据：</Strong>「最近查过」（最多 12
          条片名和海报地址）和「我的平台」开关，保存在 App 自己的本地数据库里，不会上传。删除 App
          即清除。
        </li>
        <li>
          <Strong>发给我们服务器的请求：</Strong>搜索时输入的片名或链接、打开的作品 ID，会发到
          api.mediaref.org
          查询。请求带的是一把所有安装共用的公开只读密钥，不能识别到你个人。服务器会看到你的 IP
          地址，只用于按 IP 限制请求频率；这类请求不记录用量统计，也不计入「待贡献」需求。
        </li>
        <li>
          <Strong>剪贴板：</Strong>只有你点「查一下」时，App
          才读取剪贴板里的链接并拿去搜索；不会在后台读取。
        </li>
        <li>
          <Strong>已安装的视频 App：</Strong>App
          在本机检查是否装了哔哩哔哩、腾讯视频、爱奇艺、优酷、芒果
          TV，用来决定「我的平台」的默认值。检查结果不离开手机。
        </li>
        <li>
          <Strong>Siri：</Strong>用 Siri 搜索时，语音由 Apple 处理，Apple 只把识别出的片名交给 App
          当作搜索词，适用 Apple 的隐私政策。
        </li>
        <li>
          <Strong>图片：</Strong>海报直接从 TMDB（image.tmdb.org）、Bangumi（lain.bgm.tv）或经
          mediaref.org 转发加载，这些服务器会看到你的 IP 地址。
        </li>
        <li>
          <Strong>跳转到视频平台：</Strong>点「去看」会打开对应平台的 App
          或网页，之后适用该平台自己的隐私政策。
        </li>
        <li>App 不包含广告、统计分析或追踪 SDK。</li>
      </Ul>

      <H2 id="website">网站</H2>
      <H3>不登录时</H3>
      <Ul>
        <li>
          <Strong>访问统计：</Strong>我们用自己部署的 Umami（u.baran.wang）统计访问量。它不设
          Cookie，记录访问的页面地址（含查询参数，例如站内搜索词）、来源页、浏览器、操作系统、设备类型和由
          IP 推断的国家或地区。
        </li>
        <li>
          <Strong>站内搜索：</Strong>搜索词会发给 TMDB 查询，查询结果在 Cloudflare 缓存约 1
          小时。我们的数据库不保存搜索词，也不把它和你关联。
        </li>
        <li>
          <Strong>第三方资源：</Strong>页面会从 Google Fonts 加载字体，从 TMDB、Bangumi
          等影视资料库加载海报（不发送 Referer），文档页会从 jsDelivr 加载图标。这些服务会看到你的
          IP 地址。
        </li>
      </Ul>
      <H3>注册和登录时</H3>
      <Ul>
        <li>
          <Strong>账号资料：</Strong>
          名字、邮箱、邮箱是否已验证；用邮箱注册时保存密码的哈希值，不保存明文。
        </li>
        <li>
          <Strong>GitHub 或 Trakt 登录：</Strong>
          从对方获取你的名字、邮箱和头像地址，并保存对方签发的访问令牌。我们向 GitHub
          只申请读取公开资料和邮箱的权限（read:user、user:email），向 Trakt 申请
          openid、profile、email。
        </li>
        <li>
          <Strong>会话：</Strong>登录后保存会话记录，包括登录时的 IP 地址和浏览器
          User-Agent，用于保持登录和安全排查。
        </li>
        <li>
          <Strong>Cookie：</Strong>只有登录所需的 Cookie（会话 Cookie，以及第三方登录时有效 10
          分钟的防伪 Cookie），没有广告或追踪 Cookie。
        </li>
        <li>
          <Strong>邮件：</Strong>我们只发验证邮箱的邮件，经 Cloudflare Email 从 noreply@mediaref.org
          发出。
        </li>
      </Ul>
      <H3>API 密钥</H3>
      <Ul>
        <li>
          密钥只保存哈希值和前几位字符（用于在列表里辨认），另有名称、权限、过期时间、最后使用时间和累计请求次数。
        </li>
        <li>
          用自己的密钥调用 API 时，我们记录用量统计：时间、密钥 ID、账号
          ID、接口、结果（查到或没查到）和 User-Agent 的第一段（例如{" "}
          <code>python-requests/2.32.3</code>）。不记录 IP 或查询内容。统计存在 Cloudflare Analytics
          Engine，网站最多展示最近 90 天。
        </li>
        <li>
          查到的作品还没有播放平台记录时，会记一条「需求」，只有作品、季数和次数，不关联任何账号、密钥或
          IP。
        </li>
        <li>
          通过 MCP 授权 AI 客户端时，会为它生成一把名为「MCP: 客户端名」的密钥；授权码 5
          分钟、访问令牌 1 小时、续期凭据 90 天后失效。
        </li>
      </Ul>
      <H3>贡献和变更请求</H3>
      <Ul>
        <li>
          你提交的变更请求、评论、线索和失效报告会和你的账号或密钥关联保存，并在网站上公开展示。
        </li>
        <li>
          这些内容会交给 AI 模型自动审核和查证（经我们自建的模型网关，或 Cloudflare Workers AI / AI
          Gateway）。发给模型的是文字内容本身，不含你的账号、名字或邮箱。
        </li>
      </Ul>

      <H2 id="processors">数据交给了谁</H2>
      <Ul>
        <li>
          <Strong>Cloudflare：</Strong>网站和 API 运行在 Cloudflare Workers 上，经 Cloudflare
          发送邮件、做缓存、限流和用量统计。Cloudflare 会为排查问题保存请求日志（含 IP
          地址和请求地址），保存期限按 Cloudflare 的设置。
        </li>
        <li>
          <Strong>数据库：</Strong>账号、会话、密钥和贡献数据存在我们的 PostgreSQL 数据库中。
        </li>
        <li>
          <Strong>TMDB：</Strong>接收站内搜索和 App 搜索的搜索词，不含任何身份信息。
        </li>
        <li>
          <Strong>GitHub、Trakt：</Strong>仅在你选择用它们登录时参与。
        </li>
        <li>
          <Strong>AI 模型服务：</Strong>见上文「贡献和变更请求」。
        </li>
      </Ul>
      <p>
        我们向豆瓣、Bangumi
        和各视频平台请求的只有作品信息，不包含你的任何数据。我们不出售、不出租个人数据，也不用于广告。
      </p>

      <H2 id="retention">保存多久</H2>
      <Ul>
        <li>账号资料、会话记录（含 IP 和 User-Agent）、已绑定的第三方令牌：目前随账号一直保存。</li>
        <li>API 密钥：你删除密钥时即删除。</li>
        <li>贡献、评论和审核记录：作为公开的修改历史长期保存。</li>
        <li>API 用量统计、Cloudflare 请求日志：按 Cloudflare 的保留期限自动过期。</li>
        <li>iOS App 的本地数据：直到你删除 App。</li>
      </Ul>

      <H2 id="rights">你的权利</H2>
      <p>
        你可以随时在网站上查看自己的账号资料和 API
        密钥、删除密钥或退出登录。网站目前还没有自助删除账号的功能；如需查阅、更正或删除你的个人数据，请通过
        <A href={ISSUES_URL}>GitHub Issues</A>
        联系我们，说明你的账号名即可，不要在公开 Issue
        中贴出邮箱等个人信息。删除账号后，你公开的贡献会保留，但不再显示与你相关的身份信息。
      </p>

      <H2 id="children">儿童</H2>
      <p>MediaRef 不面向 13 岁以下儿童，我们不会有意收集儿童的个人信息。</p>

      <H2 id="changes">政策变更</H2>
      <p>政策更新时，我们会修改本页并更新顶部的生效日期。</p>

      <H2 id="contact">联系我们</H2>
      <p>
        运营主体：BARANWANG LTD。有关隐私的问题请提交到 <A href={ISSUES_URL}>GitHub Issues</A>。
      </p>
    </>
  );
}

function English() {
  return (
    <>
      <H2 id="english">Privacy Policy (English)</H2>
      <p>
        Effective {EFFECTIVE_DATE}. MediaRef (the mediaref.org website, the api.mediaref.org API and
        the MediaRef iOS app) is operated by BARANWANG LTD. If this version and the Chinese version
        above differ, the Chinese version prevails. We do not sell data, show ads or track you
        across apps.
      </p>

      <H3>iOS app</H3>
      <Ul>
        <li>
          No account. The app does not ask for your name, email, contacts, location or device
          identifiers.
        </li>
        <li>
          &ldquo;Recently viewed&rdquo; (up to 12 titles and poster URLs) and your &ldquo;My
          platforms&rdquo; switches are stored only in the app&rsquo;s local database on your device
          and are removed when you delete the app.
        </li>
        <li>
          Search text and the IDs of titles you open are sent to api.mediaref.org with a public
          read-only key shared by every install, so requests are not tied to you. The server sees
          your IP address and uses it only for rate limiting; these requests are not counted in
          usage statistics or demand.
        </li>
        <li>
          The clipboard is read only when you tap the &ldquo;查一下&rdquo; (look it up) button.
        </li>
        <li>
          The app checks on-device which video apps are installed to preset &ldquo;My
          platforms&rdquo;; the result never leaves your device.
        </li>
        <li>
          Siri voice requests are handled by Apple, which passes only the recognised title to the
          app.
        </li>
        <li>
          Posters load from TMDB (image.tmdb.org), Bangumi (lain.bgm.tv) or through mediaref.org,
          which see your IP address. Opening a video platform hands you over to that
          platform&rsquo;s own privacy policy.
        </li>
        <li>The app contains no advertising, analytics or tracking SDKs.</li>
      </Ul>

      <H3>Website</H3>
      <Ul>
        <li>
          Visits are counted with our self-hosted, cookie-free Umami instance (u.baran.wang): page
          URL (including query parameters such as search text), referrer, browser, OS, device type
          and country derived from your IP address.
        </li>
        <li>
          Site search text is sent to TMDB and its results are cached at Cloudflare for about an
          hour. We do not store search text in our database.
        </li>
        <li>
          Pages load fonts from Google Fonts, posters from catalog sites such as TMDB and Bangumi
          (without a Referer), and documentation icons from jsDelivr.
        </li>
        <li>
          Accounts: name, email and its verification status; a password hash if you sign up with
          email. Signing in with GitHub (scopes read:user, user:email) or Trakt (openid, profile,
          email) gives us your name, email and avatar URL, and we store the access tokens they
          issue.
        </li>
        <li>
          Sessions store the IP address and browser user agent at sign-in. Cookies are only those
          needed for sign-in (the session cookie and a 10-minute anti-forgery cookie for third-party
          sign-in).
        </li>
        <li>
          The only email we send is email verification, from noreply@mediaref.org via Cloudflare
          Email.
        </li>
        <li>
          API keys are stored as a hash plus their first few characters, with name, permissions,
          expiry, last use and request count. Calls with your own key record usage: time, key ID,
          account ID, endpoint, result and the first token of the User-Agent; no IP address or query
          content. The website shows up to the last 90 days.
        </li>
        <li>
          When a looked-up title has no platform records, we count a &ldquo;demand&rdquo; for that
          title and season only, with no account, key or IP address attached.
        </li>
        <li>
          Change requests, comments, leads and invalidation reports are stored with your account or
          key and shown publicly. Their text is reviewed by AI models (through our own model gateway
          or Cloudflare Workers AI / AI Gateway) without your account, name or email.
        </li>
      </Ul>

      <H3>Service providers</H3>
      <p>
        Cloudflare runs the website and API and handles email, caching, rate limiting, usage
        statistics and request logs (including IP addresses), kept for Cloudflare&rsquo;s retention
        period. Account and contribution data live in our PostgreSQL database. TMDB receives search
        text only; GitHub and Trakt only take part if you sign in with them. Requests to Douban,
        Bangumi and video platforms carry title information only, never your data.
      </p>

      <H3>Retention</H3>
      <p>
        Account data, sessions (with IP and user agent) and linked tokens are currently kept for as
        long as the account exists. API keys are deleted when you delete them. Contributions are
        kept as public edit history. Usage statistics and Cloudflare logs expire on
        Cloudflare&rsquo;s schedule. App data stays on your device until you delete the app.
      </p>

      <H3>Your rights</H3>
      <p>
        You can view your account and keys, delete keys and sign out on the website. Self-service
        account deletion is not available yet: to access, correct or delete your personal data, open
        an issue at <A href={ISSUES_URL}>GitHub Issues</A> with your account name, and do not post
        your email publicly. After deletion, your public contributions remain without your identity.
      </p>

      <H3>Children, changes and contact</H3>
      <p>
        MediaRef is not directed at children under 13. When this policy changes we update this page
        and its effective date. Operator: BARANWANG LTD. Contact:{" "}
        <A href={ISSUES_URL}>GitHub Issues</A>.
      </p>
    </>
  );
}

function Strong({ children }: { children: ReactNode }) {
  return <strong className="font-semibold text-foreground">{children}</strong>;
}
