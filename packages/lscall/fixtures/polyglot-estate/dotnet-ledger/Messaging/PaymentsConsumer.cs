using Confluent.Kafka;
using DotnetLedger.Data;
using DotnetLedger.Models;

namespace DotnetLedger.Messaging;

public class PaymentsConsumer : BackgroundService
{
    private readonly IConfiguration _config;
    private readonly IServiceScopeFactory _scopes;

    public PaymentsConsumer(IConfiguration config, IServiceScopeFactory scopes)
    {
        _config = config;
        _scopes = scopes;
    }

    protected override Task ExecuteAsync(CancellationToken stoppingToken) => Task.Run(async () =>
    {
        var cfg = new ConsumerConfig
        {
            BootstrapServers = _config["Kafka:BootstrapServers"],
            GroupId = "dotnet-ledger",
        };
        using var consumer = new ConsumerBuilder<string, string>(cfg).Build();
        consumer.Subscribe("payments.settled");
        while (!stoppingToken.IsCancellationRequested)
        {
            var result = consumer.Consume(stoppingToken);
            using var scope = _scopes.CreateScope();
            var db = scope.ServiceProvider.GetRequiredService<LedgerDb>();
            db.LedgerEntries.Add(new LedgerEntry { PaymentId = result.Message.Key });
            await db.SaveChangesAsync(stoppingToken);
        }
    }, stoppingToken);
}
