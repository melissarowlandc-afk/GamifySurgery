import type { StaffMemberView } from "./types";

const wholeDollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const dollarsAndCents = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const dollars = (value: number) => (Number.isInteger(value) ? wholeDollars : dollarsAndCents).format(value);

export function StaffPayDetails({ employee, onIncreaseSalary }: {
  employee: StaffMemberView;
  onIncreaseSalary: (employeeId: string, catchUpSalary?: number) => void;
}) {
  const { catchUpOffer, expectedHourlyPay, payAdvice, welfareNotice } = employee;
  if (expectedHourlyPay === undefined && !welfareNotice) return null;
  return (
    <div className="staff-pay-details">
      {expectedHourlyPay === undefined ? null : <p>Pay {employee.salaryLabel} · expected <strong>{dollars(expectedHourlyPay)}/hr</strong></p>}
      {welfareNotice ? <p className="staff-welfare-badge"><strong>{welfareNotice.badge}</strong> · {welfareNotice.cause}</p> : null}
      {catchUpOffer ? <>
        <button className="staff-pay-catch-up" type="button" onClick={() => onIncreaseSalary(employee.id, catchUpOffer.salary)}>
          Raise to {dollars(catchUpOffer.salary)}/hr (+{dollars(catchUpOffer.operatingDayIncrease)}/operating day)
        </button>
        <p>Estimated morale after raise {catchUpOffer.moraleAfter}%.</p>
      </> : null}
      {payAdvice ? <p>{payAdvice}</p> : null}
    </div>
  );
}
