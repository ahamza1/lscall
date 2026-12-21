using System.Net.Http.Json;
using DotnetLedger.Models;

namespace DotnetLedger.Clients;

public class NotifyClient
{
    private readonly HttpClient _http;

    public NotifyClient(HttpClient http)
    {
        _http = http;
    }

    public async Task EntryRecordedAsync(LedgerEntry entry)
    {
        var res = await _http.PostAsJsonAsync("/notifications", new { entry.Id, entry.Amount });
        res.EnsureSuccessStatusCode();
    }
}
