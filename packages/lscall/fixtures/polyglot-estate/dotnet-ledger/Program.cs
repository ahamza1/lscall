using DotnetLedger.Clients;
using DotnetLedger.Data;
using DotnetLedger.Messaging;
using DotnetLedger.Models;
using Microsoft.EntityFrameworkCore;

var builder = WebApplication.CreateBuilder(args);

builder.Services.AddDbContext<LedgerDb>(o => o.UseNpgsql(builder.Configuration.GetConnectionString("Ledger")));
builder.Services.AddHttpClient<NotifyClient>(c =>
    c.BaseAddress = new Uri(Environment.GetEnvironmentVariable("NOTIFY_URL") ?? "http://localhost:8080"));
builder.Services.AddHostedService<PaymentsConsumer>();
builder.Services.AddControllers();

var app = builder.Build();

var ledger = app.MapGroup("/ledger");
ledger.MapPost("/entries", async (LedgerEntry entry, LedgerDb db, NotifyClient notify) =>
{
    db.LedgerEntries.Add(entry);
    await db.SaveChangesAsync();
    await notify.EntryRecordedAsync(entry);
    return Results.Created($"/ledger/entries/{entry.Id}", entry);
});

app.MapControllers();
app.Run();
