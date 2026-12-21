using System.ComponentModel.DataAnnotations.Schema;

namespace DotnetLedger.Models;

[Table("ledger_entries")]
public class LedgerEntry
{
    public int Id { get; set; }
    public string PaymentId { get; set; } = "";
    public decimal Amount { get; set; }
}
