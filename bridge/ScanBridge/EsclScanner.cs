using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Xml.Linq;

namespace ScanBridge;

/// <summary>
/// Driverless network scanning with eSCL (Apple AirScan / Mopria), which most network printers and
/// all-in-ones made since about 2014 speak. No Windows driver is needed: scanners are found on the
/// local network with Bonjour (mDNS, "_uscan._tcp" / "_uscans._tcp") or added by address, and pages
/// are fetched over HTTP(S) as JPEG.
/// </summary>
public static class EsclScanner
{
    public const string IdPrefix = "escl:";
    private const string ScanNs = "http://schemas.hp.com/imaging/escl/2011/05/03";
    private const string PwgNs = "http://www.pwg.org/schemas/2010/12/sm";

    private static readonly XNamespace Scan = ScanNs;
    private static readonly XNamespace Pwg = PwgNs;

    public record Device(string BaseUrl, string Name, string Manufacturer, string? Uuid)
    {
        [System.Text.Json.Serialization.JsonIgnore] public string Id => IdPrefix + BaseUrl;
        [System.Text.Json.Serialization.JsonIgnore] public ScannerInfo Info => new(Id, Name, Manufacturer);
    }

    // ------------------------------------------------------------------ HTTP

    private static readonly HttpClient Http = CreateClient();

    private static HttpClient CreateClient()
    {
        var handler = new SocketsHttpHandler
        {
            ConnectTimeout = TimeSpan.FromSeconds(6),
            UseProxy = false, // scanners are on the local network
            SslOptions =
            {
                // Scanners use self-signed certificates. Only local-network addresses are ever contacted.
                RemoteCertificateValidationCallback = (_, _, _, _) => true
            }
        };
        return new HttpClient(handler) { Timeout = Timeout.InfiniteTimeSpan };
    }

    private static async Task<HttpResponseMessage> SendAsync(HttpRequestMessage msg, TimeSpan timeout, CancellationToken ct)
    {
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(timeout);
        try
        {
            return await Http.SendAsync(msg, HttpCompletionOption.ResponseContentRead, cts.Token);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new ScanException("The scanner didn't respond in time. It may be asleep or off the network: wake it up and try again.", 504);
        }
        catch (HttpRequestException ex)
        {
            throw new ScanException($"Couldn't reach the scanner over the network ({ex.Message}). Check it's on and on the same network as this PC.", 503);
        }
    }

    // ------------------------------------------------------------------ list

    private static readonly object CacheGate = new();
    private static List<Device> _found = [];
    private static DateTime _foundAt = DateTime.MinValue;

    /// <summary>Scanners found on the network plus any added by address. Discovery takes about 1.5 s, then is cached briefly.</summary>
    public static async Task<IReadOnlyList<Device>> ListAsync(bool fresh = false)
    {
        List<Device> found;
        lock (CacheGate) found = _found;
        if (fresh || DateTime.UtcNow - _foundAt > TimeSpan.FromSeconds(30))
        {
            try
            {
                found = await DiscoverAsync(TimeSpan.FromMilliseconds(1500));
                lock (CacheGate) { _found = found; _foundAt = DateTime.UtcNow; }
            }
            catch (Exception ex)
            {
                AppLog.Write("Network scanner discovery failed", ex);
            }
        }
        var all = new List<Device>(found);
        foreach (var d in LoadSaved())
            if (!all.Any(x => SameDevice(x, d))) all.Add(d);
        return all;
    }

    private static bool SameDevice(Device a, Device b) =>
        (a.Uuid is not null && a.Uuid.Equals(b.Uuid, StringComparison.OrdinalIgnoreCase)) ||
        a.BaseUrl.Equals(b.BaseUrl, StringComparison.OrdinalIgnoreCase);

    /// <summary>The scanner for an ID. The ID holds its address, so no new search of the network is needed.</summary>
    public static Device? Find(string id)
    {
        var url = id.StartsWith(IdPrefix) ? id[IdPrefix.Length..] : id;
        List<Device> known;
        lock (CacheGate) known = [.. _found, .. LoadSaved()];
        return known.FirstOrDefault(d => d.BaseUrl.Equals(url, StringComparison.OrdinalIgnoreCase))
               ?? (Uri.TryCreate(url, UriKind.Absolute, out var u) && IsLocalAddress(u.Host) ? new Device(url, u.Host, "", null) : null);
    }

    // ------------------------------------------------------------------ saved (added by address)

    private static string SavedFile => Path.Combine(AppPaths.DataFolder, "network-scanners.json");

    private static List<Device> LoadSaved()
    {
        try
        {
            if (!File.Exists(SavedFile)) return [];
            return JsonSerializer.Deserialize<List<Device>>(File.ReadAllText(SavedFile)) ?? [];
        }
        catch (Exception ex)
        {
            AppLog.Write("Couldn't read the saved network scanners", ex);
            return [];
        }
    }

    private static void Save(List<Device> list)
    {
        Directory.CreateDirectory(AppPaths.DataFolder);
        File.WriteAllText(SavedFile, JsonSerializer.Serialize(list, new JsonSerializerOptions { WriteIndented = true }));
    }

    /// <summary>
    /// Adds a scanner by its address ("192.168.1.40", "printer.local", or a full eSCL URL), after checking it answers.
    /// </summary>
    public static async Task<Device> AddAsync(string address)
    {
        address = address.Trim();
        if (address.Length == 0) throw new ScanException("Enter the scanner's IP address.", 400);
        var candidates = new List<string>();
        if (Uri.TryCreate(address, UriKind.Absolute, out var u) && (u.Scheme == "http" || u.Scheme == "https"))
        {
            var path = u.AbsolutePath.TrimEnd('/');
            candidates.Add($"{u.Scheme}://{u.Authority}{(path.Length > 0 ? path : "/eSCL")}");
        }
        else
        {
            var host = address.TrimEnd('/');
            candidates.AddRange([$"http://{host}/eSCL", $"https://{host}/eSCL", $"http://{host}:8080/eSCL", $"https://{host}:9096/eSCL"]);
        }

        foreach (var baseUrl in candidates)
        {
            if (!IsLocalAddress(new Uri(baseUrl).Host))
                throw new ScanException("Only scanners on your local network can be added.", 400);
            try
            {
                var caps = await GetCapabilitiesAsync(baseUrl, CancellationToken.None, TimeSpan.FromSeconds(5));
                var device = new Device(baseUrl, caps.MakeAndModel ?? $"Network scanner {new Uri(baseUrl).Host}", caps.Manufacturer ?? "", caps.Uuid);
                var saved = LoadSaved();
                saved.RemoveAll(d => SameDevice(d, device));
                saved.Add(device);
                Save(saved);
                AppLog.Write($"Added network scanner {device.Name} at {baseUrl}");
                return device;
            }
            catch (ScanException)
            {
                /* try the next address form */
            }
        }
        throw new ScanException($"No driverless (AirScan/eSCL) scanner answered at {address}. Check the address, and that scanning over the network is turned on in the printer's settings.", 404);
    }

    public static bool Remove(string id)
    {
        var url = id.StartsWith(IdPrefix) ? id[IdPrefix.Length..] : id;
        var saved = LoadSaved();
        var removed = saved.RemoveAll(d => d.BaseUrl.Equals(url, StringComparison.OrdinalIgnoreCase)) > 0;
        if (removed) Save(saved);
        return removed;
    }

    /// <summary>Private (RFC 1918), link-local, loopback or .local names only: the bridge never scans from the internet.</summary>
    private static bool IsLocalAddress(string host)
    {
        if (host.EndsWith(".local", StringComparison.OrdinalIgnoreCase) || !host.Contains('.')) return true;
        if (!IPAddress.TryParse(host.Trim('[', ']'), out var ip)) return false;
        if (IPAddress.IsLoopback(ip)) return true;
        if (ip.AddressFamily == AddressFamily.InterNetworkV6) return ip.IsIPv6LinkLocal || ip.IsIPv6UniqueLocal || ip.IsIPv6SiteLocal;
        var b = ip.GetAddressBytes();
        return b[0] == 10 || (b[0] == 172 && b[1] >= 16 && b[1] <= 31) || (b[0] == 192 && b[1] == 168) || (b[0] == 169 && b[1] == 254);
    }

    // ------------------------------------------------------------------ capabilities

    public record Capabilities(
        string? MakeAndModel,
        string? Manufacturer,
        string? Uuid,
        bool Platen,
        bool Feeder,
        bool Duplex,
        int[] Resolutions,
        string[] ColorModes,
        string[] Formats,
        int MaxWidth,
        int MaxHeight);

    public static async Task<Capabilities> GetCapabilitiesAsync(string baseUrl, CancellationToken ct, TimeSpan? timeout = null)
    {
        using var res = await SendAsync(new HttpRequestMessage(HttpMethod.Get, baseUrl + "/ScannerCapabilities"), timeout ?? TimeSpan.FromSeconds(10), ct);
        if (!res.IsSuccessStatusCode)
            throw new ScanException($"The scanner didn't send its capabilities (HTTP {(int)res.StatusCode}).", 502);
        var xml = await res.Content.ReadAsStringAsync(ct);
        return ParseCapabilities(xml);
    }

    public static Capabilities ParseCapabilities(string xml)
    {
        XDocument doc;
        try { doc = XDocument.Parse(xml); }
        catch (Exception ex) { throw new ScanException("The scanner's answer couldn't be read: " + ex.Message, 502); }
        var root = doc.Root!;
        string? Val(XName n) => root.Element(n)?.Value.Trim();
        var platen = root.Element(Scan + "Platen");
        var adf = root.Element(Scan + "Adf");
        var inputCaps = new[] { platen?.Element(Scan + "PlatenInputCaps"), adf?.Element(Scan + "AdfSimplexInputCaps"), adf?.Element(Scan + "AdfDuplexInputCaps") }
            .Where(e => e is not null).Select(e => e!).ToList();

        var resolutions = inputCaps.SelectMany(c => c.Descendants(Scan + "DiscreteResolution"))
            .Select(r => int.TryParse(r.Element(Scan + "XResolution")?.Value, out var x) ? x : 0)
            .Where(x => x > 0).Distinct().OrderBy(x => x).ToArray();
        var colorModes = inputCaps.SelectMany(c => c.Descendants(Scan + "ColorMode")).Select(e => e.Value.Trim()).Distinct().ToArray();
        var formats = inputCaps.SelectMany(c => c.Descendants().Where(e => e.Name == Pwg + "DocumentFormat" || e.Name == Scan + "DocumentFormatExt"))
            .Select(e => e.Value.Trim()).Distinct().ToArray();
        int Max(string name) => inputCaps.Select(c => int.TryParse(c.Element(Scan + name)?.Value, out var v) ? v : 0).DefaultIfEmpty(0).Max();

        var model = Val(Pwg + "MakeAndModel");
        var manufacturer = Val(Scan + "Manufacturer") ?? model?.Split(' ', 2)[0];
        return new Capabilities(
            model, manufacturer, Val(Scan + "UUID"),
            platen is not null, adf is not null, adf?.Element(Scan + "AdfDuplexInputCaps") is not null,
            resolutions, colorModes, formats, Max("MaxWidth"), Max("MaxHeight"));
    }

    // ------------------------------------------------------------------ scan

    public static async Task<ScanResult> ScanAsync(ScanRequest req, int maxPages)
    {
        var stop = ScanProgress.StopToken;
        var device = Find(req.DeviceId ?? "")
                     ?? throw new ScanException("That network scanner isn't available any more. Click Retry to refresh the list.", 404);
        var caps = await GetCapabilitiesAsync(device.BaseUrl, stop);

        var feeder = req.Source != ScanSource.Flatbed;
        if (feeder && !caps.Feeder) throw new ScanException("This scanner has no document feeder. Choose Flatbed.", 400);
        if (!feeder && !caps.Platen) throw new ScanException("This scanner has no flatbed glass. Choose Feeder.", 400);
        var duplex = req.Source == ScanSource.Duplex;
        if (duplex && !caps.Duplex) throw new ScanException("This scanner's feeder scans one side only. Choose Feeder, 2-sided by flipping the stack.", 400);

        if (feeder && await FeederEmptyAsync(device.BaseUrl, stop))
            throw ScanErrors.FromHResult(unchecked((int)0x80210003));

        var dpi = caps.Resolutions.Length == 0 ? req.Dpi : caps.Resolutions.OrderBy(r => Math.Abs(r - req.Dpi)).ThenByDescending(r => r).First();
        // Black and white isn't available as JPEG, so ask for grayscale (the add-in's B&W look can clean it up).
        var color = req.Color == ColorMode.Color ? "RGB24" : "Grayscale8";
        if (caps.ColorModes.Length > 0 && !caps.ColorModes.Contains(color)) color = caps.ColorModes.Contains("RGB24") ? "RGB24" : caps.ColorModes[0];
        if (caps.Formats.Length > 0 && !caps.Formats.Contains("image/jpeg"))
            throw new ScanException("This scanner can't send JPEG pages over the network. Use its Windows driver instead.", 400);

        var (w, h) = req.PageSize switch
        {
            PageSize.Legal => (2550, 4200),
            PageSize.A4 => (2480, 3508),
            _ => (2550, 3300)
        };
        if (caps.MaxWidth > 0) w = Math.Min(w, caps.MaxWidth);
        if (caps.MaxHeight > 0) h = Math.Min(h, caps.MaxHeight);

        var settings = BuildSettings(feeder ? "Feeder" : "Platen", duplex, color, dpi, w, h);
        AppLog.Write($"eSCL scan: {device.Name} at {device.BaseUrl}, {(feeder ? duplex ? "feeder 2-sided" : "feeder" : "flatbed")}, {dpi} dpi, {color}");

        var job = await CreateJobAsync(device.BaseUrl, settings, stop);
        var pages = new List<string>();
        string? warning = null;
        string? note = null;
        try
        {
            while (pages.Count < maxPages)
            {
                if (stop.IsCancellationRequested)
                {
                    note = ScanProgress.StoppedNote(pages.Count);
                    break;
                }
                var (status, bytes) = await NextDocumentAsync(job, stop);
                if (status == HttpStatusCode.NotFound || status == HttpStatusCode.Gone) break; // no more pages
                if (bytes is null)
                {
                    warning = $"The scanner stopped with an error (HTTP {(int)status}) after {pages.Count} page{(pages.Count == 1 ? "" : "s")}.";
                    if (pages.Count == 0) throw new ScanException($"The scanner reported an error (HTTP {(int)status}). Check for a jam or an open cover and try again.", 502);
                    break;
                }
                pages.Add(Convert.ToBase64String(bytes));
                ScanProgress.Pages(pages.Count);
                if (!feeder) break; // the glass holds one page
            }
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested)
        {
            note = ScanProgress.StoppedNote(pages.Count);
        }
        finally
        {
            if (stop.IsCancellationRequested || pages.Count >= maxPages) _ = CancelJobAsync(job);
        }
        if (pages.Count >= maxPages) warning ??= $"Stopped at {maxPages} pages, the limit per scan.";
        return new ScanResult(pages, warning, note);
    }

    public static string BuildSettings(string inputSource, bool duplex, string color, int dpi, int width, int height)
    {
        var doc = new XDocument(
            new XDeclaration("1.0", "UTF-8", null),
            new XElement(Scan + "ScanSettings",
                new XAttribute(XNamespace.Xmlns + "scan", ScanNs),
                new XAttribute(XNamespace.Xmlns + "pwg", PwgNs),
                new XElement(Pwg + "Version", "2.0"),
                new XElement(Pwg + "ScanRegions",
                    new XElement(Pwg + "ScanRegion",
                        new XElement(Pwg + "Height", height),
                        new XElement(Pwg + "ContentRegionUnits", "escl:ThreeHundredthsOfInches"),
                        new XElement(Pwg + "Width", width),
                        new XElement(Pwg + "XOffset", 0),
                        new XElement(Pwg + "YOffset", 0))),
                new XElement(Pwg + "InputSource", inputSource),
                duplex ? new XElement(Scan + "Duplex", "true") : null,
                new XElement(Scan + "ColorMode", color),
                new XElement(Scan + "XResolution", dpi),
                new XElement(Scan + "YResolution", dpi),
                new XElement(Pwg + "DocumentFormat", "image/jpeg"),
                new XElement(Scan + "DocumentFormatExt", "image/jpeg")));
        return doc.Declaration + "\n" + doc.Root;
    }

    private static async Task<bool> FeederEmptyAsync(string baseUrl, CancellationToken ct)
    {
        try
        {
            using var res = await SendAsync(new HttpRequestMessage(HttpMethod.Get, baseUrl + "/ScannerStatus"), TimeSpan.FromSeconds(8), ct);
            if (!res.IsSuccessStatusCode) return false;
            var xml = await res.Content.ReadAsStringAsync(ct);
            return xml.Contains("ScannerAdfEmpty", StringComparison.Ordinal);
        }
        catch (ScanException)
        {
            return false; // status is optional: let the scan itself report problems
        }
    }

    private static async Task<string> CreateJobAsync(string baseUrl, string settings, CancellationToken ct)
    {
        for (var attempt = 1; ; attempt++)
        {
            var msg = new HttpRequestMessage(HttpMethod.Post, baseUrl + "/ScanJobs")
            {
                Content = new StringContent(settings, Encoding.UTF8, "text/xml")
            };
            using var res = await SendAsync(msg, TimeSpan.FromSeconds(30), ct);
            if (res.StatusCode == HttpStatusCode.Created || res.IsSuccessStatusCode)
            {
                var loc = res.Headers.Location ?? throw new ScanException("The scanner accepted the scan but didn't say where to collect it.", 502);
                var url = loc.IsAbsoluteUri ? loc : new Uri(new Uri(baseUrl + "/"), loc);
                // Some scanners answer with their own host name or http://localhost; keep the address we reached.
                var b = new Uri(baseUrl);
                return new UriBuilder(url) { Scheme = b.Scheme, Host = b.Host, Port = b.Port }.Uri.ToString().TrimEnd('/');
            }
            if (res.StatusCode == HttpStatusCode.ServiceUnavailable && attempt < 5)
            {
                await Task.Delay(1500 * attempt, ct); // busy or warming up
                continue;
            }
            throw res.StatusCode switch
            {
                HttpStatusCode.ServiceUnavailable => new ScanException("The scanner is busy. Try again in a moment.", 409),
                HttpStatusCode.Conflict => new ScanException("The scanner couldn't start: check the feeder has paper and the cover is closed.", 409),
                _ => new ScanException($"The scanner refused the scan (HTTP {(int)res.StatusCode}). Try another resolution or source.", 502)
            };
        }
    }

    private static async Task<(HttpStatusCode, byte[]?)> NextDocumentAsync(string job, CancellationToken ct)
    {
        for (var attempt = 1; ; attempt++)
        {
            using var res = await SendAsync(new HttpRequestMessage(HttpMethod.Get, job + "/NextDocument"), TimeSpan.FromSeconds(180), ct);
            if (res.IsSuccessStatusCode) return (res.StatusCode, await res.Content.ReadAsByteArrayAsync(ct));
            if (res.StatusCode == HttpStatusCode.ServiceUnavailable && attempt < 30)
            {
                await Task.Delay(1000, ct); // still scanning
                continue;
            }
            return (res.StatusCode, null);
        }
    }

    private static async Task CancelJobAsync(string job)
    {
        try
        {
            using var res = await SendAsync(new HttpRequestMessage(HttpMethod.Delete, job), TimeSpan.FromSeconds(5), CancellationToken.None);
        }
        catch { /* best effort */ }
    }

    // ------------------------------------------------------------------ discovery (mDNS)

    private static readonly string[] Services = ["_uscan._tcp.local", "_uscans._tcp.local"];

    public static async Task<List<Device>> DiscoverAsync(TimeSpan listen)
    {
        var query = BuildQuery(Services);
        var mdns = new IPEndPoint(IPAddress.Parse("224.0.0.251"), 5353);
        var sockets = new List<UdpClient>();
        foreach (var ni in NetworkInterface.GetAllNetworkInterfaces())
        {
            if (ni.OperationalStatus != OperationalStatus.Up || ni.NetworkInterfaceType == NetworkInterfaceType.Loopback || !ni.SupportsMulticast) continue;
            foreach (var ua in ni.GetIPProperties().UnicastAddresses)
            {
                if (ua.Address.AddressFamily != AddressFamily.InterNetwork) continue;
                try
                {
                    // Sent from an ordinary port, so responders answer us directly (RFC 6762 §6.7) and
                    // Windows' own mDNS service, which holds port 5353, is left alone.
                    var udp = new UdpClient(new IPEndPoint(ua.Address, 0));
                    udp.Client.SetSocketOption(SocketOptionLevel.IP, SocketOptionName.MulticastInterface, ua.Address.GetAddressBytes());
                    await udp.SendAsync(query, query.Length, mdns);
                    sockets.Add(udp);
                }
                catch (Exception ex)
                {
                    AppLog.Write($"mDNS query on {ua.Address} failed: {ex.Message}");
                }
            }
        }

        var replies = new List<(byte[] Data, IPAddress From)>();
        using var cts = new CancellationTokenSource(listen);
        await Task.WhenAll(sockets.Select(async udp =>
        {
            try
            {
                while (!cts.IsCancellationRequested)
                {
                    var r = await udp.ReceiveAsync(cts.Token);
                    lock (replies) replies.Add((r.Buffer, r.RemoteEndPoint.Address));
                }
            }
            catch (OperationCanceledException) { }
            catch (Exception) { }
            finally { udp.Dispose(); }
        }));

        var devices = new List<Device>();
        foreach (var (data, from) in replies)
        {
            try
            {
                foreach (var d in ParseReply(data, from))
                {
                    var existing = devices.FindIndex(x => SameDevice(x, d) || (x.Uuid is not null && x.Uuid == d.Uuid));
                    if (existing < 0) devices.Add(d);
                    else if (devices[existing].BaseUrl.StartsWith("https") && d.BaseUrl.StartsWith("http:")) devices[existing] = d; // plain HTTP is more reliable
                }
            }
            catch (Exception ex)
            {
                AppLog.Write($"Unreadable mDNS reply from {from}: {ex.Message}");
            }
        }
        return devices;
    }

    public static byte[] BuildQuery(IEnumerable<string> names)
    {
        var list = names.ToList();
        var ms = new MemoryStream();
        void U16(int v) { ms.WriteByte((byte)(v >> 8)); ms.WriteByte((byte)v); }
        U16(0); U16(0); U16(list.Count); U16(0); U16(0); U16(0);
        foreach (var name in list)
        {
            foreach (var label in name.Split('.'))
            {
                var b = Encoding.UTF8.GetBytes(label);
                ms.WriteByte((byte)b.Length);
                ms.Write(b);
            }
            ms.WriteByte(0);
            U16(12);        // PTR
            U16(0x8001);    // IN, unicast response wanted
        }
        return ms.ToArray();
    }

    private record Rr(string Name, int Type, byte[] Data, int DataOffset, int DataLength);

    /// <summary>Reads an mDNS reply and returns the eSCL scanners it describes.</summary>
    public static List<Device> ParseReply(byte[] msg, IPAddress from)
    {
        int pos = 0;
        int U16() { var v = (msg[pos] << 8) | msg[pos + 1]; pos += 2; return v; }
        _ = U16(); _ = U16();
        var qd = U16(); var an = U16(); var ns = U16(); var ar = U16();
        for (var i = 0; i < qd; i++) { ReadName(msg, ref pos); pos += 4; }
        var records = new List<Rr>();
        for (var i = 0; i < an + ns + ar; i++)
        {
            var name = ReadName(msg, ref pos);
            var type = U16();
            _ = U16(); // class
            pos += 4;  // ttl
            var len = U16();
            records.Add(new Rr(name, type, msg, pos, len));
            pos += len;
        }

        var devices = new List<Device>();
        foreach (var ptr in records.Where(r => r.Type == 12 && Services.Contains(r.Name, StringComparer.OrdinalIgnoreCase)))
        {
            var p = ptr.DataOffset;
            var instance = ReadName(msg, ref p);
            var srv = records.FirstOrDefault(r => r.Type == 33 && r.Name.Equals(instance, StringComparison.OrdinalIgnoreCase));
            if (srv is null) continue;
            var sp = srv.DataOffset + 4;
            var port = (msg[sp] << 8) | msg[sp + 1];
            sp += 2;
            var target = ReadName(msg, ref sp);
            var txt = records.FirstOrDefault(r => r.Type == 16 && r.Name.Equals(instance, StringComparison.OrdinalIgnoreCase));
            var kv = txt is null ? new Dictionary<string, string>() : ReadTxt(msg, txt.DataOffset, txt.DataLength);
            var a = records.FirstOrDefault(r => r.Type == 1 && r.Name.Equals(target, StringComparison.OrdinalIgnoreCase) && r.DataLength == 4);
            var ip = a is not null ? new IPAddress(msg.AsSpan(a.DataOffset, 4)) : from;

            var secure = ptr.Name.StartsWith("_uscans", StringComparison.OrdinalIgnoreCase);
            var rs = kv.TryGetValue("rs", out var r0) ? r0.Trim('/') : "eSCL";
            var baseUrl = $"{(secure ? "https" : "http")}://{ip}{((secure && port == 443) || (!secure && port == 80) ? "" : ":" + port)}/{rs}";
            var label = instance.Split("._uscan", 2)[0];
            var name = kv.TryGetValue("ty", out var ty) && ty.Length > 0 ? ty : label;
            var mfg = kv.TryGetValue("mfg", out var m) ? m : kv.TryGetValue("usb_MFG", out var m2) ? m2 : name.Split(' ', 2)[0];
            devices.Add(new Device(baseUrl, name, mfg, kv.TryGetValue("UUID", out var uuid) ? uuid.ToLowerInvariant() : null));
        }
        return devices;
    }

    private static Dictionary<string, string> ReadTxt(byte[] msg, int offset, int length)
    {
        var d = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var end = offset + length;
        while (offset < end)
        {
            int len = msg[offset++];
            if (len == 0 || offset + len > end) break;
            var s = Encoding.UTF8.GetString(msg, offset, len);
            offset += len;
            var eq = s.IndexOf('=');
            if (eq > 0) d[s[..eq]] = s[(eq + 1)..];
        }
        return d;
    }

    private static string ReadName(byte[] msg, ref int pos)
    {
        var labels = new List<string>();
        var p = pos;
        var jumped = false;
        for (var guard = 0; guard < 128; guard++)
        {
            int len = msg[p];
            if (len == 0) { p++; break; }
            if ((len & 0xC0) == 0xC0)
            {
                var target = ((len & 0x3F) << 8) | msg[p + 1];
                if (!jumped) pos = p + 2;
                jumped = true;
                p = target;
                continue;
            }
            labels.Add(Encoding.UTF8.GetString(msg, p + 1, len));
            p += len + 1;
        }
        if (!jumped) pos = p;
        return string.Join('.', labels);
    }

    /// <summary>"HP OfficeJet Pro 9010 series [AB12CD]" → "hp officejet pro 9010", to spot the same scanner listed by its driver.</summary>
    public static string ModelKey(string name)
    {
        var s = name.ToLowerInvariant();
        var cut = s.IndexOfAny(['[', '(']);
        if (cut > 0) s = s[..cut];
        s = s.Replace("series", "").Replace("mfp", "").Replace("printer", "").Replace("scanner", "");
        return string.Join(' ', s.Split(new[] { ' ', '-', '_' }, StringSplitOptions.RemoveEmptyEntries));
    }
}
